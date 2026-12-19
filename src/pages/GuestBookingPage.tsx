"use client";

import { useEffect, useMemo, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  Calendar, Users, Tag, CreditCard, Check, ChevronRight, ChevronLeft,
  Star, Sparkles, AlertCircle, Lock, ShieldCheck, Loader2,
  Minus, Plus, X,
} from "lucide-react";
import { ROOMS, formatINR, waLink, type Room } from "@/lib/site-data";
import { useHashRoute } from "@/lib/router";
import PageHeader from "@/components/site/PageHeader";
import { GoldFoilText, MagneticButton } from "@/components/site/visuals";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

// Extend window for Razorpay
declare global {
  interface Window {
    Razorpay?: any;
  }
}

const STEPS = ["Dates & Room", "Guest Details", "Coupon & Payment", "Confirmation"];

const DARSHAN_SLOTS = [
  { value: "", label: "No preference" },
  { value: "NIRMALYA", label: "Mangala Aarti darshan (3:00 AM)" },
  { value: "USHA", label: "Usha Pooja (8:30 AM)" },
  { value: "DEEPARADHANA", label: "Deeparadhana (6:15 PM)" },
];

const PAYMENT_METHODS = [
  { value: "RAZORPAY_FULL", label: "Full Payment", subLabel: "Pay 100% now via Razorpay", icon: "💳" },
  { value: "RAZORPAY_ADVANCE", label: "20% Advance", subLabel: "Pay 20% now, rest at hotel", icon: "💵" },
  { value: "COD", label: "Pay at Hotel", subLabel: "Pay 100% on arrival", icon: "🏨" },
];

// AUDIT FIX (R4 — decorative flags): the admin's ONLINE_BOOKING /
// RAZORPAY_PAYMENTS / CASH_ON_DELIVERY toggles were never honoured — the
// page always offered all three options and a disabled option only failed
// AFTER the guest filled the whole form. Options now filter on the live
// flags from /api/feature-flags/public (server-side /api/guest-booking
// enforces the same gates).

// Max guests per booking - increased from 6 to 8 per business rule
const MAX_GUESTS = 8;

type RoomSelection = { slug: string; quantity: number };

export default function GuestBookingPage() {
  const { navigate } = useHashRoute();
  const [step, setStep] = useState(0);
  // Multi-room selection state: array of {slug, quantity}
  // (was: `selectedRoom: string` which only allowed one room per booking)
  const [selectedRooms, setSelectedRooms] = useState<RoomSelection[]>([]);
  const [checkIn, setCheckIn] = useState("");
  const [checkOut, setCheckOut] = useState("");
  const [guests, setGuests] = useState(2);
  // Total guests is auto-suggested from sum(room.capacity × quantity)
  // but the customer can still override it up to MAX_GUESTS=8.
  const [guestOverride, setGuestOverride] = useState(false);
  const [guestName, setGuestName] = useState("");
  const [guestPhone, setGuestPhone] = useState("");
  const [guestEmail, setGuestEmail] = useState("");
  // Invoice-specific fields (optional - for B2B guests who want GST invoice)
  const [guestGSTIN, setGuestGSTIN] = useState("");
  const [guestAddress, setGuestAddress] = useState("");
  const [arrivalTime, setArrivalTime] = useState("");
  const [departureTime, setDepartureTime] = useState("");
  const [showInvoiceFields, setShowInvoiceFields] = useState(false);
  const [darshanSlot, setDarshanSlot] = useState("");
  const [couponCode, setCouponCode] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("RAZORPAY_ADVANCE");
  // AUDIT FIX (R4): payment options filtered by the admin's live feature
  // flags (falls back to all options if the flags endpoint is unreachable).
  const [payMethods, setPayMethods] = useState(PAYMENT_METHODS);
  // AUDIT FIX (static mock rooms): the page used to render the hardcoded
  // ROOMS array from site-data while the backend priced and validated
  // against the DB — admin price edits/deactivations never showed here and
  // guests saw one price but were charged another. Rooms now come from
  // /api/rooms (CMS) with the static array only as a loading fallback.
  const [rooms, setRooms] = useState<Room[]>(ROOMS);
  // AUDIT FIX (today-only availability): availability was fetched for TODAY
  // alone and used to gate ALL dates — a room sold out today but free next
  // week showed "SOLD OUT" (lost bookings), and the inverse let guests pay
  // for dates that 409'd after payment. Availability is now keyed by date
  // and evaluated across the SELECTED stay window.
  const [availabilityByDate, setAvailabilityByDate] = useState<Record<string, Record<string, number>>>({});
  const [roomTotals, setRoomTotals] = useState<Record<string, number>>({}); // slug -> totalUnits
  const [validatedCouponCode, setValidatedCouponCode] = useState("");
  const [demoMode, setDemoMode] = useState(false);
  const [bookings, setBookings] = useState<any[]>([]); // multiple room bookings
  const [creating, setCreating] = useState(false);
  // Snapshot of the rooms selected at submit time (used in Confirmation step
  // because selectedRooms is wiped after submit)
  const [bookedRoomsSnapshot, setBookedRoomsSnapshot] = useState<RoomSelection[]>([]);

  const todayISO = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local

  useEffect(() => {
    // Live rooms from the CMS (admin edits reflect immediately).
    fetch("/api/rooms", { cache: "no-store" })
      .then(r => r.json())
      .then(j => {
        if (Array.isArray(j.rooms) && j.rooms.length > 0) {
          setRooms(j.rooms);
          // AUDIT FIX (R5 — phantom preselect): a ?room= slug that isn't in
          // the live room list (deactivated room, typo, stale campaign
          // link) used to preselect a room that never renders in the grid —
          // Continue was enabled, pricing 404'd into a ₹0 breakdown, and
          // the guest only hit the error after filling the whole form.
          // Drop any preselected slug that isn't bookable.
          const liveSlugs = new Set(j.rooms.map((r: any) => r.slug));
          setSelectedRooms(prev => prev.filter(s => liveSlugs.has(s.slug)));
        }
      })
      .catch(() => {});

    // 60 days of availability, keyed by room -> date -> units left.
    fetch("/api/availability?days=60", { cache: "no-store" })
      .then(r => r.json())
      .then(j => {
        const byDate: Record<string, Record<string, number>> = {};
        const totals: Record<string, number> = {};
        for (const a of j.availability || []) {
          const dayMap: Record<string, number> = {};
          for (const d of a.days || []) dayMap[d.date] = d.available;
          byDate[a.roomSlug] = dayMap;
          totals[a.roomSlug] = a.totalUnits || 5;
        }
        setAvailabilityByDate(byDate);
        setRoomTotals(totals);
      })
      .catch(() => {});

    // AUDIT FIX (R4): ?room= preselect was gated on source === "google-hotels" —
    // every other inbound link (room detail CTA, campaigns) was ignored.
    // Any ?room= param now preselects; analytics still records the source.
    const params = new URLSearchParams(window.location.search);
    const source = params.get("source");
    const roomSlug = params.get("room");
    if (roomSlug) {
      setSelectedRooms(prev =>
        prev.length === 0 ? [{ slug: roomSlug, quantity: 1 }] : prev,
      );
      if (source === "google-hotels") {
        fetch("/api/analytics", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            eventType: "PAGE_VIEW",
            page: "/book",
            properties: { source: "google-hotels", roomSlug },
          }),
        }).catch(() => {});
      }
      window.history.replaceState(null, "", "/book");
    }

    // AUDIT FIX (R4): only offer payment options the admin has enabled.
    fetch("/api/feature-flags/public", { cache: "no-store" })
      .then(r => r.json())
      .then(j => {
        const flags = j?.flags || {};
        const filtered = PAYMENT_METHODS.filter(p => {
          if (p.value === "COD") return flags.CASH_ON_DELIVERY !== false;
          return flags.RAZORPAY_PAYMENTS !== false;
        });
        if (filtered.length > 0) {
          setPayMethods(filtered);
          // If the currently-selected method just got filtered out, fall
          // back to the first available one. (Functional update — no stale
          // closure on paymentMethod.)
          setPaymentMethod(prev =>
            filtered.some(p => p.value === prev) ? prev : filtered[0].value,
          );
        }
      })
      .catch(() => {});
  }, []);

  // Availability for a room across the SELECTED stay window (or the next 7
  // days when no dates are picked). undefined = no data (don't gate).
  const roomAvailability = (slug: string): number | undefined => {
    const dayMap = availabilityByDate[slug];
    if (!dayMap) return undefined;
    const dates: string[] = [];
    if (checkIn && checkOut && checkOut > checkIn) {
      for (let d = new Date(`${checkIn}T00:00:00.000Z`); d < new Date(`${checkOut}T00:00:00.000Z`); d = new Date(d.getTime() + 86400000)) {
        dates.push(d.toISOString().slice(0, 10));
      }
    } else {
      for (let i = 0; i < 7; i++) {
        const d = new Date(`${todayISO()}T00:00:00.000Z`);
        dates.push(new Date(d.getTime() + i * 86400000).toISOString().slice(0, 10));
      }
    }
    let min: number | undefined;
    for (const dt of dates) {
      const v = dayMap[dt];
      if (typeof v === "number") min = min === undefined ? v : Math.min(min, v);
    }
    return min;
  };

  // ===== Multi-room helpers =====
  const getRoomQuantity = (slug: string) =>
    selectedRooms.find(s => s.slug === slug)?.quantity || 0;

  const setRoomQuantity = (slug: string, qty: number) => {
    setSelectedRooms(prev => {
      const without = prev.filter(s => s.slug !== slug);
      if (qty <= 0) return without;
      return [...without, { slug, quantity: qty }];
    });
  };

  // Live total guests = sum(room.capacity × quantity)
  const computedGuests = useMemo(() => {
    return selectedRooms.reduce((sum, s) => {
      const room = rooms.find(r => r.slug === s.slug);
      return sum + (room?.capacity || 0) * s.quantity;
    }, 0);
  }, [selectedRooms, rooms]);

  // Sync guests state with computedGuests unless user is overriding
  useEffect(() => {
    if (!guestOverride && computedGuests > 0) {
      setGuests(Math.min(computedGuests, MAX_GUESTS));
    } else if (!guestOverride) {
      // No rooms selected - default to 2
      setGuests(2);
    }
  }, [computedGuests, guestOverride]);

  const totalSelectedRooms = selectedRooms.reduce((n, s) => n + s.quantity, 0);
  const hasSelection = totalSelectedRooms > 0;

  // AUDIT FIX (no date validation): reversed dates, past dates and >30-night
  // stays all reached the payment step and failed there (after the guest had
  // filled in everything). Validated up front now.
  const nightsSelected = checkIn && checkOut
    ? Math.round((new Date(`${checkOut}T00:00:00.000Z`).getTime() - new Date(`${checkIn}T00:00:00.000Z`).getTime()) / 86400000)
    : 0;
  const datesValid =
    !!checkIn && !!checkOut && nightsSelected > 0 &&
    checkIn >= todayISO() && nightsSelected <= 30;
  const dateError =
    !checkIn || !checkOut
      ? ""
      : nightsSelected <= 0
        ? "Check-out must be after check-in"
        : checkIn < todayISO()
          ? "Check-in date cannot be in the past"
          : nightsSelected > 30
            ? "Online bookings are limited to 30 nights — contact us for longer stays"
            : "";

  // Fetch pricing for each selected room when rooms/dates change
  const [pricingMap, setPricingMap] = useState<Record<string, any>>({});
  const [couponResult, setCouponResult] = useState<any>(null);

  useEffect(() => {
    if (!hasSelection || !checkIn || !checkOut) {
      setPricingMap({});
      return;
    }
    let active = true;
    Promise.all(
      selectedRooms.map(async s => {
        const r = await fetch(`/api/pricing?roomSlug=${s.slug}&checkIn=${checkIn}&checkOut=${checkOut}`);
        const j = await r.json();
        return [s.slug, j];
      })
    )
      .then(results => {
        if (!active) return;
        const map: Record<string, any> = {};
        for (const [slug, j] of results as any) map[slug] = j;
        setPricingMap(map);
        setCouponResult(null);
        setValidatedCouponCode("");
      })
      // AUDIT FIX: a single failed fetch rejected the whole Promise.all
      // unhandled — pricing stayed empty and submit silently dropped rooms.
      .catch(() => {
        if (active) setPricingMap({});
      });
    return () => { active = false; };
  }, [selectedRooms, checkIn, checkOut, hasSelection]);

  // Aggregate pricing across all selected rooms
  const aggregatePricing = useMemo(() => {
    if (!hasSelection) return null;
    let baseTotal = 0;
    let dynamicTotal = 0;
    let earlyBirdDiscount = 0;
    let earlyBirdActive = false;
    let earlyBirdCampaign = "";
    let nights = 0;
    for (const s of selectedRooms) {
      const p = pricingMap[s.slug];
      if (!p) continue;
      baseTotal += (p.baseTotal || 0) * s.quantity;
      dynamicTotal += (p.dynamicTotal || 0) * s.quantity;
      earlyBirdDiscount += (p.earlyBird?.discount || 0) * s.quantity;
      if (p.earlyBird?.active) {
        earlyBirdActive = true;
        earlyBirdCampaign = p.earlyBird.campaignName;
      }
      nights = p.nights || 0;
    }
    const finalTotal = dynamicTotal - earlyBirdDiscount;
    return {
      baseTotal,
      dynamicTotal,
      earlyBird: {
        active: earlyBirdActive,
        discount: earlyBirdDiscount,
        campaignName: earlyBirdCampaign,
        discountPercent: earlyBirdActive && dynamicTotal > 0 ? Math.round((earlyBirdDiscount * 100) / dynamicTotal) : 0,
      },
      nights,
      finalTotal,
    };
  }, [selectedRooms, pricingMap, hasSelection]);

  const validateCoupon = async () => {
    if (!couponCode || !aggregatePricing) return;
    const r = await fetch("/api/pricing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: couponCode, bookingAmount: aggregatePricing.finalTotal }),
    });
    const j = await r.json();
    // AUDIT FIX: a FLAT coupon larger than the cart showed a negative total
    // (and the server would cap it — displayed total ≠ charged total).
    if (j.valid && typeof j.discount === "number") {
      j.discount = Math.min(j.discount, aggregatePricing.finalTotal);
    }
    setCouponResult(j);
    setValidatedCouponCode(j.valid ? couponCode : "");
    if (j.valid) toast.success(j.message);
    else toast.error(j.message);
  };

  const [razorpayLoaded, setRazorpayLoaded] = useState(false);

  // Load Razorpay checkout.js script
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.Razorpay) { setRazorpayLoaded(true); return; }
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.async = true;
    script.onload = () => setRazorpayLoaded(true);
    document.body.appendChild(script);
  }, []);

  const submit = async () => {
    if (!datesValid) {
      toast.error(dateError || "Please pick valid check-in and check-out dates");
      setStep(0);
      return;
    }
    setCreating(true);

    // Calculate final amount across all rooms + coupon
    const couponDiscount = couponResult?.valid ? couponResult.discount : 0;
    const finalAmount = (aggregatePricing?.finalTotal || 0) - couponDiscount;

    // If Razorpay (full or 20% advance) selected, open the checkout modal
    if ((paymentMethod === "RAZORPAY_FULL" || paymentMethod === "RAZORPAY_ADVANCE") && razorpayLoaded && aggregatePricing) {
      // Calculate the amount to charge via Razorpay:
      // - RAZORPAY_FULL: 100% of total
      // - RAZORPAY_ADVANCE: 20% of total (rest payable at hotel)
      const razorpayAmount = paymentMethod === "RAZORPAY_ADVANCE"
        ? Math.round(finalAmount * 0.20)  // 20% advance
        : finalAmount;                     // full payment
      const advanceAmount = paymentMethod === "RAZORPAY_ADVANCE" ? razorpayAmount : null;

      try {
        // 1. Create order on server
        const orderRes = await fetch("/api/razorpay/create-order", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            amount: razorpayAmount * 100, // convert to paise
            receipt: `GD-${Date.now()}`,
            notes: {
              rooms: selectedRooms.map(s => `${s.slug}x${s.quantity}`).join(","),
              guestName, checkIn, checkOut,
              paymentType: paymentMethod === "RAZORPAY_ADVANCE" ? "20% ADVANCE" : "FULL",
            },
          }),
        });
        const order = await orderRes.json();
        if (!order.orderId) {
          toast.error("Failed to create payment order");
          setCreating(false);
          return;
        }

        // Check if demo mode - skip Razorpay modal, go straight to booking
        if (order.demo) {
          setDemoMode(true);
          toast.info(paymentMethod === "RAZORPAY_ADVANCE"
            ? "Demo mode: 20% advance simulated."
            : "Demo mode: Payment simulated. Add Razorpay keys for real payments.");
          await createBookings("pay_demo_" + Math.random().toString(36).slice(2, 14), advanceAmount);
          return;
        }

        // 2. Open Razorpay checkout (real mode only)
        const rzp = new window.Razorpay({
          key: order.keyId,
          amount: order.amount,
          currency: order.currency || "INR",
          name: "Guruvayur Dham",
          description: paymentMethod === "RAZORPAY_ADVANCE"
            ? `20% advance (₹${razorpayAmount}) · Balance ₹${finalAmount - razorpayAmount} at hotel`
            : `Full payment · ${totalSelectedRooms} room(s) · ${aggregatePricing.nights} night(s)`,
          image: "/icon-192.png",
          order_id: order.orderId,
          prefill: {
            name: guestName,
            contact: guestPhone,
            email: guestEmail || undefined,
          },
          theme: { color: "#D4C4A8" },
          handler: async (response: any) => {
            // AUDIT FIX (money captured, UI stuck): this handler had no
            // try/catch — a network blip AFTER a successful payment left the
            // button on "Processing…" forever with NO booking and NO refund
            // (guests retried and paid twice).
            let verifiedPaymentId: string | undefined;
            try {
              // 3. Verify payment on server
              const verifyRes = await fetch("/api/razorpay/verify", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  razorpay_order_id: response.razorpay_order_id,
                  razorpay_payment_id: response.razorpay_payment_id,
                  razorpay_signature: response.razorpay_signature,
                }),
              });
              const verify = await verifyRes.json();
              if (!verify.verified) {
                // AUDIT FIX (R5): no automatic refund runs on THIS path (the
                // auto-refund only fires when booking CREATION fails after
                // payment — here creation was never attempted; the Razorpay
                // webhook flags it to staff instead). Don't promise one.
                toast.error("Payment verification failed. If money was deducted, our team will refund it — please contact us at +91-90908 20208 with your payment reference.");
                setCreating(false);
                return;
              }
              verifiedPaymentId = verify.paymentId;
              // 4. Create all the bookings with the verified payment + advance info
              await createBookings(verify.paymentId, advanceAmount);
            } catch {
              if (verifiedPaymentId) {
                // Payment verified but booking creation failed — retry once
                // with the SAME paymentId (never charge twice).
                toast.error("Payment received but confirmation failed — retrying now. Please do NOT pay again.");
                try {
                  await createBookings(verifiedPaymentId, advanceAmount);
                  return;
                } catch {
                  /* fall through */
                }
                toast.error(`We have your payment (${verifiedPaymentId}). Our team will contact you shortly — please do NOT pay again.`);
                setCreating(false);
              } else {
                toast.error("Payment status could not be confirmed. Please contact us at +91-90908 20208 BEFORE retrying so you are not charged twice.");
                setCreating(false);
              }
            }
          },
          modal: {
            ondismiss: () => {
              toast.info("Payment cancelled. Your booking was not created.");
              setCreating(false);
            },
          },
        });
        rzp.on("payment.failed", (resp: any) => {
          toast.error(`Payment failed: ${resp.error?.description || "Unknown error"}`);
          setCreating(false);
        });
        rzp.open();
      } catch {
        toast.error("Payment initialization failed");
        setCreating(false);
      }
      return;
    }

    // Non-Razorpay methods (UPI, CARD, COD) · direct booking
    await createBookings();
  };

  // ===== MULTI-ROOM BOOKING CREATION =====
  // Loops through selectedRooms, creating one Booking per (room × quantity)
  // under the same guest + parentReference for grouping in the admin.
  const createBookings = async (paymentId?: string, advanceAmount?: number | null) => {
    if (!aggregatePricing) {
      toast.error("Pricing not yet calculated. Please wait a moment and try again.");
      setCreating(false);
      return;
    }
    // Snapshot rooms before submit so the Confirmation step can show them
    // even after we wipe the selection state.
    setBookedRoomsSnapshot([...selectedRooms]);

    const parentRef = `GD-${Date.now().toString(36).toUpperCase()}`;
    // AUDIT FIX (stale coupon): the CURRENT input text was sent even when it
    // differed from the code that was actually validated — the server then
    // applied a different (or invalid) discount than the screen promised.
    const couponDiscount = couponResult?.valid ? couponResult.discount : 0;
    const couponCodeFinal = couponResult?.valid && validatedCouponCode === couponCode ? couponCode : undefined;
    const totalFinalAmount = aggregatePricing.finalTotal - couponDiscount;

    // Per-room proportion of coupon discount (proportional by room finalTotal)
    const totalRoomFinal = aggregatePricing.finalTotal;

    const newBookings: any[] = [];
    let successCount = 0;
    let firstError: string | null = null;

    // AUDIT FIX (silent room drop): a room whose pricing failed to load was
    // silently skipped while the toast claimed "All rooms confirmed!".
    const missingPricing = selectedRooms.filter(s => !pricingMap[s.slug]);
    if (missingPricing.length > 0) {
      toast.error("Prices couldn't be loaded for all selected rooms. Please go back and try again.");
      setCreating(false);
      return;
    }

    for (const sel of selectedRooms) {
      const room = rooms.find(r => r.slug === sel.slug);
      if (!room) continue;
      const pricing = pricingMap[sel.slug];
      if (!pricing) continue;

      // Each unit of the room is a separate booking row (so each gets its
      // own booking reference, availability decrement, channel sync, etc.)
      for (let unit = 0; unit < sel.quantity; unit++) {
        // Proportion of coupon for this unit
        const unitRoomFinal = pricing.finalTotal;
        const unitCouponDiscount =
          couponDiscount > 0 && totalRoomFinal > 0
            ? Math.round((couponDiscount * unitRoomFinal) / totalRoomFinal)
            : 0;
        const unitFinal = unitRoomFinal - unitCouponDiscount;

        try {
          const r = await fetch("/api/guest-booking", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              roomSlug: sel.slug,
              guestName, guestPhone, guestEmail: guestEmail || undefined,
              guestGSTIN: guestGSTIN || undefined,
              guestAddress: guestAddress || undefined,
              arrivalTime: arrivalTime || undefined,
              departureTime: departureTime || undefined,
              checkIn, checkOut,
              guests: Math.min(guests, room.capacity),
              couponCode: couponCodeFinal,
              // (couponContextAmount removed — the server now computes the
              // cart context itself from the payment/parentReference link.)
              darshanSlot: darshanSlot || undefined,
              paymentMethod,
              advanceAmount: advanceAmount || undefined,
              paymentId,
              parentReference: parentRef, // groups all bookings of same reservation
              isMultiRoom: totalSelectedRooms > 1,
            }),
          });
          const j = await r.json();
          if (j.error) {
            if (!firstError) firstError = j.message || j.error;
            // If a room is sold out mid-loop, stop and report - remaining
            // rooms in this reservation are not booked (caller can see
            // the partial success in the confirmation step).
            break;
          } else {
            newBookings.push(j);
            successCount++;
          }
        } catch {
          if (!firstError) firstError = "Network error - some rooms may not have been booked. Please contact us.";
          break;
        }
      }
      if (firstError) break; // break out of outer loop too
    }

    setBookings(newBookings);

    if (successCount === 0) {
      toast.error(firstError || "Booking failed. Please try again.");
    } else if (firstError) {
      toast.warning(`Partially booked: ${successCount} of ${totalSelectedRooms} rooms confirmed. ${firstError}`);
      setStep(3);
    } else {
      setStep(3);
      toast.success(`All ${successCount} room booking(s) confirmed! Refs: ${newBookings.map(b => b.booking.reference).join(", ")}`);
    }

    // Clear selection after successful submit (keep snapshot for confirmation)
    if (successCount > 0) {
      setSelectedRooms([]);
    }
    setCreating(false);
  };

  return (
    <div className="animate-page-reveal">
      <PageHeader
        eyebrow="Book Your Stay"
        icon={Calendar}
        title={<>Instant <GoldFoilText>Booking</GoldFoilText></>}
        subtitle="Real-time availability, dynamic pricing, instant confirmation. No booking fee."
        crumbs={[{ label: "Home", route: "/" }, { label: "Book Now" }]}
      />

      <section className="bg-ink py-12">
        <div className="container-x max-w-4xl">
          {/* Step indicator */}
          <div className="mb-8 flex items-center justify-between">
            {STEPS.map((s, i) => (
              <div key={i} className="flex items-center">
                <div className={cn(
                  "grid h-10 w-10 place-items-center rounded-full border-2 text-sm font-bold transition-all",
                  i === step ? "border-champagne bg-champagne text-ink" : i < step ? "border-green-500 bg-green-500/15 text-green-300" : "border-champagne/20 text-ivory/40"
                )}>
                  {i < step ? <Check className="h-5 w-5" /> : i + 1}
                </div>
                <span className={cn("ml-2 hidden text-xs font-semibold sm:block", i === step ? "text-champagne" : "text-ivory/40")}>{s}</span>
                {i < STEPS.length - 1 && <div className={cn("mx-3 h-px w-8 sm:w-16", i < step ? "bg-green-500/50" : "bg-champagne/20")} />}
              </div>
            ))}
          </div>

          <div className="card-luxe p-6 sm:p-8">
            {/* Step 1: Dates & Multi-Room Selection */}
            {step === 0 && (
              <motion.div initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }}>
                <h2 className="font-serif text-2xl text-ivory">Pick Dates & Select Rooms</h2>
                <p className="mt-1 text-xs text-ivory/50">
                  Book multiple rooms for your group · quantity steppers below each room · max {MAX_GUESTS} guests per booking.
                </p>

                <div className="mt-4 grid gap-4 sm:grid-cols-3">
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-ivory/50">Check-in</label>
                    <input type="date" min={todayISO()} value={checkIn} onChange={(e) => setCheckIn(e.target.value)} className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none" />
                    <p className="mt-1 text-[10px] text-champagne/70">Check-in from 11:30 AM</p>
                  </div>
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-ivory/50">Check-out</label>
                    <input type="date" min={checkIn ? checkIn : todayISO()} value={checkOut} onChange={(e) => setCheckOut(e.target.value)} className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none" />
                    {dateError && <p className="mt-1 text-[10px] font-semibold text-red-300">{dateError}</p>}
                    <p className="mt-1 text-[10px] text-champagne/70">Check-out by 11:00 AM</p>
                  </div>
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-ivory/50 flex items-center justify-between">
                      <span>Total Guests</span>
                      {guestOverride && (
                        <button
                          type="button"
                          onClick={() => setGuestOverride(false)}
                          className="text-[9px] text-champagne underline"
                        >
                          Auto-calc from rooms
                        </button>
                      )}
                    </label>
                    <select
                      value={guests}
                      onChange={(e) => {
                        setGuests(parseInt(e.target.value));
                        setGuestOverride(true);
                      }}
                      className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none"
                    >
                      {Array.from({ length: MAX_GUESTS }, (_, i) => i + 1).map(n => (
                        <option key={n} value={n}>{n} guest{n > 1 ? "s" : ""}</option>
                      ))}
                    </select>
                    <p className="mt-1 text-[10px] text-ivory/40">
                      {guestOverride
                        ? "Manually set"
                        : hasSelection
                        ? `Auto from ${totalSelectedRooms} room(s) · max capacity ${computedGuests}`
                        : "Select rooms below to auto-calc"}
                    </p>
                  </div>
                </div>

                <h3 className="mt-8 font-serif text-lg text-ivory flex items-center gap-2">
                  Select Rooms
                  {totalSelectedRooms > 0 && (
                    <span className="rounded-full border border-champagne/30 bg-champagne/10 px-2 py-0.5 text-[10px] font-semibold text-champagne">
                      {totalSelectedRooms} selected
                    </span>
                  )}
                </h3>
                <p className="mt-1 text-xs text-ivory/50">
                  Use the + / - buttons on each room to add multiple rooms · book 2 Deluxe rooms for a group of 4-6, or a Suite + Deluxe combo for the family.
                </p>

                {/* Multi-room selection grid - each card has its own quantity stepper */}
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  {rooms.map((r) => {
                    const av = roomAvailability(r.slug);
                    const soldOut = av === 0;
                    const qty = getRoomQuantity(r.slug);
                    // Use gallery[0] if image is empty - more reliable for DB-backed rooms
                    const displayImg = r.gallery?.[0] || r.image;
                    return (
                      <div
                        key={r.slug}
                        className={cn(
                          "flex flex-col rounded-xl border p-3 transition-all",
                          qty > 0
                            ? "border-champagne bg-champagne/10"
                            : soldOut
                            ? "border-red-500/20 opacity-50"
                            : "border-champagne/10 hover:border-champagne/30"
                        )}
                      >
                        <div className="flex items-center gap-3">
                          {/* Display image - use gallery[0] for accuracy */}
                          <img
                            src={displayImg}
                            alt={`${r.name} at Guruvayur Dham · ${r.shortDesc}`}
                            className="h-16 w-20 flex-shrink-0 rounded-lg object-cover photo-cinematic"
                            loading="lazy"
                          />
                          <div className="flex-1 min-w-0">
                            <p className="font-serif text-sm text-ivory">{r.name}</p>
                            <p className="text-xs text-ivory/50">{r.capacity} guests · {r.bedType}</p>
                            <p className="text-sm font-semibold text-gold-foil">
                              {formatINR(r.price)}
                              <span className="text-xs text-ivory/40">/night</span>
                            </p>
                            {/* OTA Commission Savings Display */}
                            <p className="mt-0.5 text-[10px] font-semibold text-green-400">
                              Save {formatINR(Math.round(r.price * 0.18))}/night vs Booking.com/MMT (no 18% commission)
                            </p>
                          </div>
                          {av !== undefined && (
                            <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-bold", soldOut ? "bg-red-500/15 text-red-300" : "bg-green-500/15 text-green-300")}>
                              {soldOut ? "SOLD OUT" : `${av} left`}
                            </span>
                          )}
                        </div>
                        {/* Quantity stepper - only show if not sold out */}
                        {!soldOut && (
                          <div className="mt-2 flex items-center justify-between border-t border-champagne/10 pt-2">
                            <span className="text-[10px] uppercase tracking-wider text-ivory/50">
                              Rooms of this type
                            </span>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => setRoomQuantity(r.slug, Math.max(0, qty - 1))}
                                disabled={qty === 0}
                                className="grid h-7 w-7 place-items-center rounded-full border border-champagne/20 text-champagne transition-colors hover:bg-champagne/10 disabled:opacity-30"
                              >
                                <Minus className="h-3.5 w-3.5" />
                              </button>
                              <span className="w-6 text-center font-semibold text-ivory">{qty}</span>
                              <button
                                type="button"
                                onClick={() => setRoomQuantity(r.slug, Math.min(qty + 1, Math.min(av ?? 5, 5)))}
                                disabled={av !== undefined && qty >= av}
                                className="grid h-7 w-7 place-items-center rounded-full border border-champagne/20 bg-champagne text-ink transition-colors hover:bg-champagne-bright disabled:opacity-30"
                              >
                                <Plus className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Aggregate pricing preview across all selected rooms */}
                {aggregatePricing && (
                  <div className="mt-6 rounded-xl border border-champagne/15 bg-ink/50 p-4">
                    <p className="font-serif text-lg text-ivory">Price Breakdown ({aggregatePricing.nights} night(s))</p>
                    <div className="mt-2 space-y-2 text-sm">
                      {/* Per-room line items */}
                      {selectedRooms.map(s => {
                        const r = rooms.find(room => room.slug === s.slug);
                        const p = pricingMap[s.slug];
                        if (!r || !p) return null;
                        return (
                          <p key={s.slug} className="flex justify-between text-ivory/70">
                            <span>{r.name} × {s.quantity}</span>
                            <span>₹{((p.dynamicTotal || p.baseTotal || 0) * s.quantity).toLocaleString("en-IN")}</span>
                          </p>
                        );
                      })}
                      {aggregatePricing.earlyBird.active && (
                        <p className="flex justify-between text-green-300">
                          <span>Early Bird ({aggregatePricing.earlyBird.campaignName})</span>
                          <span>-₹{aggregatePricing.earlyBird.discount.toLocaleString("en-IN")}</span>
                        </p>
                      )}
                      <p className="flex justify-between border-t border-champagne/10 pt-2 font-serif text-lg text-gold-foil">
                        <span>Total</span>
                        <span>₹{aggregatePricing.finalTotal.toLocaleString("en-IN")}</span>
                      </p>
                    </div>
                  </div>
                )}

                <div className="mt-6 flex justify-end">
                  <button
                    onClick={() => setStep(1)}
                    disabled={!hasSelection || !datesValid}
                    className="btn-luxe disabled:opacity-40"
                  >
                    Continue <ChevronRight className="h-4 w-4" />
                  </button>
                </div>
              </motion.div>
            )}

            {/* Step 2: Guest Details */}
            {step === 1 && (
              <motion.div initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }}>
                <h2 className="font-serif text-2xl text-ivory">Guest Details</h2>
                {/* Summary chip - shows what rooms were booked */}
                <div className="mt-2 rounded-xl border border-champagne/15 bg-ink-card/50 p-3">
                  <p className="text-[10px] uppercase tracking-wider text-champagne">Your Reservation</p>
                  <div className="mt-1 space-y-0.5 text-xs text-ivory/80">
                    {selectedRooms.map(s => {
                      const r = rooms.find(room => room.slug === s.slug);
                      if (!r) return null;
                      return (
                        <div key={s.slug} className="flex justify-between">
                          <span>{r.name}</span>
                          <span>× {s.quantity}</span>
                        </div>
                      );
                    })}
                    <div className="flex justify-between border-t border-champagne/10 pt-1 mt-1 text-champagne">
                      <span>Total guests</span>
                      <span>{guests}</span>
                    </div>
                  </div>
                </div>
                <div className="mt-4 grid gap-4 sm:grid-cols-2">
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-ivory/50">Full Name *</label>
                    <input value={guestName} onChange={(e) => setGuestName(e.target.value)} placeholder="Rajesh Sharma" className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none" />
                  </div>
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-ivory/50">Phone / WhatsApp *</label>
                    <input value={guestPhone} onChange={(e) => setGuestPhone(e.target.value)} placeholder="+91 98765 43210" className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none" />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="text-[10px] uppercase tracking-wider text-ivory/50">Email</label>
                    <input value={guestEmail} onChange={(e) => setGuestEmail(e.target.value)} placeholder="rajesh@example.com" className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none" />
                  </div>
                </div>
                <div className="mt-4">
                  <label className="text-[10px] uppercase tracking-wider text-ivory/50">Preferred Darshan Slot (free reminder)</label>
                  <select value={darshanSlot} onChange={(e) => setDarshanSlot(e.target.value)} className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none">
                    {DARSHAN_SLOTS.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
                  </select>
                </div>

                {/* Optional GST invoice fields - collapsible, for B2B guests */}
                <div className="mt-4 rounded-xl border border-champagne/15 bg-ink-card/50 p-4">
                  <button
                    type="button"
                    onClick={() => setShowInvoiceFields(v => !v)}
                    className="flex w-full items-center justify-between text-left"
                  >
                    <span className="text-[10px] font-bold uppercase tracking-wider text-champagne">
                      Need a GST invoice? (optional)
                    </span>
                    <ChevronRight className={`h-3 w-3 text-champagne transition-transform ${showInvoiceFields ? "rotate-90" : ""}`} />
                  </button>
                  {showInvoiceFields && (
                    <div className="mt-3 grid gap-3 sm:grid-cols-2">
                      <div>
                        <label className="text-[10px] uppercase tracking-wider text-ivory/50">Your GSTIN</label>
                        <input
                          value={guestGSTIN}
                          onChange={(e) => setGuestGSTIN(e.target.value.toUpperCase())}
                          placeholder="09ABCDE1234F1Z5"
                          maxLength={15}
                          className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none"
                        />
                      </div>
                      <div>
                        <label className="text-[10px] uppercase tracking-wider text-ivory/50">Billing Address</label>
                        <input
                          value={guestAddress}
                          onChange={(e) => setGuestAddress(e.target.value)}
                          placeholder="City, State"
                          className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none"
                        />
                      </div>
                      <div>
                        <label className="text-[10px] uppercase tracking-wider text-ivory/50">Arrival Time</label>
                        <input
                          value={arrivalTime}
                          onChange={(e) => setArrivalTime(e.target.value)}
                          placeholder="11:30 am"
                          className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none"
                        />
                      </div>
                      <div>
                        <label className="text-[10px] uppercase tracking-wider text-ivory/50">Departure Time</label>
                        <input
                          value={departureTime}
                          onChange={(e) => setDepartureTime(e.target.value)}
                          placeholder="11:00 am"
                          className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none"
                        />
                      </div>
                      <p className="col-span-2 text-[10px] text-ivory/40">
                        These appear on your tax invoice. Leave blank if not applicable.
                      </p>
                    </div>
                  )}
                </div>

                <div className="mt-6 flex justify-between">
                  <button onClick={() => setStep(0)} className="btn-ghost-luxe"><ChevronLeft className="h-4 w-4" /> Back</button>
                  <button onClick={() => setStep(2)} disabled={!guestName || !guestPhone} className="btn-luxe disabled:opacity-40">Continue <ChevronRight className="h-4 w-4" /></button>
                </div>
              </motion.div>
            )}

            {/* Step 3: Coupon & Payment */}
            {step === 2 && (
              <motion.div initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }}>
                <h2 className="font-serif text-2xl text-ivory">Coupon & Payment</h2>

                {/* Coupon */}
                <div className="mt-4 rounded-xl border border-champagne/15 bg-ink/50 p-4">
                  <label className="text-[10px] uppercase tracking-wider text-ivory/50 flex items-center gap-1"><Tag className="h-3 w-3" /> Coupon Code</label>
                  <div className="mt-2 flex gap-2">
                    <input value={couponCode} onChange={(e) => {
                      const v = e.target.value.toUpperCase();
                      setCouponCode(v);
                      // AUDIT FIX (stale coupon result): editing the code after
                      // Apply kept showing the OLD discount while submit sent
                      // the NEW code — mismatched totals vs the charge.
                      if (couponResult && v !== validatedCouponCode) setCouponResult(null);
                    }} placeholder="EARLYBIRD10" className="flex-1 rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none" />
                    <button onClick={validateCoupon} disabled={!couponCode} className="rounded-lg bg-champagne px-4 py-2 text-sm font-semibold text-ink disabled:opacity-40">Apply</button>
                  </div>
                  {couponResult?.valid && <p className="mt-2 text-xs text-green-300">✓ {couponResult.message}</p>}
                  {couponResult && !couponResult.valid && <p className="mt-2 text-xs text-red-300">✗ {couponResult.message}</p>}
                  <p className="mt-2 text-[10px] text-ivory/40">Try: EARLYBIRD10, EKADASI2026, RETURN15, WEEKDAY5</p>
                </div>

                {/* Payment method */}
                <div className="mt-4">
                  <label className="text-[10px] uppercase tracking-wider text-ivory/50">Payment Method</label>
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    {payMethods.map(p => (
                      <button key={p.value} onClick={() => setPaymentMethod(p.value)} className={cn("flex items-center gap-3 rounded-xl border p-3 text-left transition-all", paymentMethod === p.value ? "border-champagne bg-champagne/10" : "border-champagne/10 hover:border-champagne/30")}>
                        <span className="text-2xl">{p.icon}</span>
                        <div>
                          <span className="text-sm text-ivory">{p.label}</span>
                          <span className="block text-[10px] text-ivory/50">{p.subLabel}</span>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Final total */}
                {aggregatePricing && (
                  <div className="mt-6 rounded-xl border border-champagne/15 bg-ink/50 p-4">
                    <p className="font-serif text-lg text-ivory">Final Amount ({totalSelectedRooms} room(s) · {aggregatePricing.nights} night(s))</p>
                    <div className="mt-2 space-y-1 text-sm">
                      <p className="flex justify-between text-ivory/70"><span>Dynamic total</span><span>₹{aggregatePricing.dynamicTotal.toLocaleString("en-IN")}</span></p>
                      {aggregatePricing.earlyBird.active && <p className="flex justify-between text-green-300"><span>Early Bird (-{aggregatePricing.earlyBird.discountPercent}%)</span><span>-₹{aggregatePricing.earlyBird.discount.toLocaleString("en-IN")}</span></p>}
                      {couponResult?.valid && <p className="flex justify-between text-green-300"><span>Coupon ({couponCode})</span><span>-₹{couponResult.discount.toLocaleString("en-IN")}</span></p>}
                      <p className="flex justify-between border-t border-champagne/10 pt-2 font-serif text-2xl text-gold-foil">
                        <span>{paymentMethod === "RAZORPAY_ADVANCE" ? "20% Advance" : "Total"}</span>
                        <span>₹{(paymentMethod === "RAZORPAY_ADVANCE"
                          ? Math.round((aggregatePricing.finalTotal - (couponResult?.discount || 0)) * 0.20)
                          : aggregatePricing.finalTotal - (couponResult?.discount || 0)
                        ).toLocaleString("en-IN")}</span>
                      </p>
                      {paymentMethod === "RAZORPAY_ADVANCE" && (
                        <p className="flex justify-between text-sm text-ivory/50">
                          <span>Balance at hotel</span>
                          <span>₹{(aggregatePricing.finalTotal - (couponResult?.discount || 0) - Math.round((aggregatePricing.finalTotal - (couponResult?.discount || 0)) * 0.20)).toLocaleString("en-IN")}</span>
                        </p>
                      )}
                    </div>
                  </div>
                )}

                <div className="mt-4 flex items-center gap-2 text-xs text-ivory/50">
                  <Lock className="h-3 w-3" /> Secure payment via Razorpay. Your card details never touch our server.
                  {(paymentMethod === "RAZORPAY_FULL" || paymentMethod === "RAZORPAY_ADVANCE") && !razorpayLoaded && (
                    <span className="ml-2 inline-flex items-center gap-1 text-champagne"><Loader2 className="h-3 w-3 animate-spin" /> Loading checkout…</span>
                  )}
                  {(paymentMethod === "RAZORPAY_FULL" || paymentMethod === "RAZORPAY_ADVANCE") && razorpayLoaded && (
                    <span className="ml-2 inline-flex items-center gap-1 text-green-300"><ShieldCheck className="h-3 w-3" /> Ready</span>
                  )}
                </div>

                {/* AUDIT FIX: this "no real payment will be charged" warning
                    used to render unconditionally — on the LIVE site every
                    guest read it and doubted the booking was real. */}
                {demoMode && (
                  <div className="mt-2 rounded-lg border border-amber-500/20 bg-amber-500/5 p-2 text-[10px] text-amber-300/80">
                    ⚠️ Demo mode: no real payment will be charged.
                  </div>
                )}

                <div className="mt-6 flex justify-between">
                  <button onClick={() => setStep(1)} className="btn-ghost-luxe"><ChevronLeft className="h-4 w-4" /> Back</button>
                  <button onClick={submit} disabled={creating || ((paymentMethod === "RAZORPAY_FULL" || paymentMethod === "RAZORPAY_ADVANCE") && !razorpayLoaded)} className="btn-luxe disabled:opacity-40">
                    {creating ? <><Loader2 className="h-4 w-4 animate-spin" /> Processing…</> : <><CreditCard className="h-4 w-4" /> {paymentMethod === "COD" ? "Confirm Booking" : paymentMethod === "RAZORPAY_ADVANCE" ? "Pay 20% & Confirm" : "Pay & Confirm"}</>}
                  </button>
                </div>
              </motion.div>
            )}

            {/* Step 4: Confirmation (multi-room) */}
            {step === 3 && bookings.length > 0 && (
              <motion.div initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }} className="text-center">
                <div className="mx-auto grid h-20 w-20 place-items-center rounded-full border border-green-500/30 bg-green-500/15">
                  <Check className="h-10 w-10 text-green-300" />
                </div>
                <h2 className="mt-4 font-serif text-3xl text-ivory">
                  {bookings.length > 1
                    ? `${bookings.length} Bookings Confirmed!`
                    : "Booking Confirmed!"}
                </h2>
                <p className="mt-1 text-sm text-ivory/60">A confirmation has been sent to your WhatsApp.</p>

                <div className="mx-auto mt-6 max-w-md rounded-xl border border-champagne/15 bg-ink/50 p-5 text-left">
                  <p className="text-xs uppercase tracking-wider text-ivory/50">Booking References</p>
                  <div className="mt-1 flex flex-wrap gap-2">
                    {bookings.map((b, i) => (
                      <span key={i} className="font-mono text-sm text-gold-foil bg-champagne/5 rounded px-2 py-1">
                        {b.booking.reference}
                      </span>
                    ))}
                  </div>
                  <div className="mt-3 space-y-2 text-sm text-ivory/70">
                    {/* List all booked rooms */}
                    {bookedRoomsSnapshot.map((s, i) => {
                      const r = rooms.find(room => room.slug === s.slug);
                      if (!r) return null;
                      return (
                        <p key={i} className="flex justify-between">
                          <span>{r.name}</span>
                          <span className="text-ivory">× {s.quantity}</span>
                        </p>
                      );
                    })}
                    <p className="flex justify-between border-t border-champagne/10 pt-2"><span>Check-in</span><span className="text-ivory">{new Date(`${checkIn}T00:00:00.000Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" })} · 11:30 AM</span></p>
                    <p className="flex justify-between"><span>Check-out</span><span className="text-ivory">{new Date(`${checkOut}T00:00:00.000Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" })} · 11:00 AM</span></p>
                    <p className="flex justify-between"><span>Guests</span><span className="text-ivory">{guests}</span></p>
                    {/* AUDIT FIX: "Amount Paid" used to show the FULL booking
                        value even when only a 20% advance was charged (and
                        the full amount for Pay-at-Hotel). */}
                    <p className="flex justify-between"><span>Amount Paid</span><span className="text-gold-foil">{paymentMethod === "COD" ? "Pay at hotel" : `₹${bookings.reduce((sum, b) => sum + (b.payment?.advanceAmount ?? ((b.payment?.status === "CAPTURED" || b.payment?.status === "DEMO") ? (b.pricing?.finalAmount || 0) : 0)), 0).toLocaleString("en-IN")}`}</span></p>
                    <p className="flex justify-between"><span>Payment</span><span className="text-green-300">{paymentMethod} ✓</span></p>
                  </div>
                  {bookings[0]?.syncResults && (
                    <div className="mt-3 rounded-lg bg-green-500/10 p-2 text-xs text-green-300">
                      ✓ Availability synced across {bookings[0].syncResults.channelsSynced} connected channel partner{bookings[0].syncResults.channelsSynced === 1 ? "" : "s"}
                    </div>
                  )}
                  {bookings[0]?.reminders?.darshan && (
                    <div className="mt-2 rounded-lg bg-champagne/10 p-2 text-xs text-champagne">🔔 Darshan reminder scheduled for your check-in day</div>
                  )}
                </div>

                <div className="mt-6 flex justify-center gap-3">
                  <MagneticButton onClick={() => navigate("/rooms")}>View Rooms</MagneticButton>
                  <MagneticButton variant="ghost" href={waLink(`Namaskaram! I just booked ${bookings.map(b => b.booking.reference).join(", ")}. I have a question.`)}>WhatsApp Us</MagneticButton>
                </div>
              </motion.div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
