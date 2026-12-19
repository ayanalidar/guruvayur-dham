#!/usr/bin/env python3
"""GuestBookingPage audit fixes:
- live CMS rooms instead of static mock array
- availability keyed by DATE (selected stay window) instead of today-only
- date validation (order / past / 30-night cap)
- Razorpay handler try/catch + post-payment recovery
- stale coupon result cleared on edit; discount capped at cart total
- honest "Amount Paid" (advance actually charged / pay-at-hotel)
- demo banner only after demo order response
- UTC-safe confirmation dates; ?room= preselect without source gate
"""
import sys

P = "/home/z/my-project/src/pages/GuestBookingPage.tsx"
src = open(P, encoding="utf-8").read()

def rep(old, new, label):
    global src
    if old not in src:
        print(f"FAIL: {label}")
        sys.exit(1)
    src = src.replace(old, new, 1)
    print(f"OK: {label}")

# ── A. state + helpers ────────────────────────────────────────────────────
rep(
    """  const [availability, setAvailability] = useState<Record<string, number>>({});""",
    """  // AUDIT FIX (static mock rooms): the page used to render the hardcoded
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
  const [demoMode, setDemoMode] = useState(false);""",
    "state declarations",
)

# ── B. initial effect: rooms + availability + room param ──────────────────
rep(
    """  // Fetch live availability
  useEffect(() => {
    fetch("/api/availability?days=1", { cache: "no-store" })
      .then(r => r.json())
      .then(j => {
        const map: Record<string, number> = {};
        for (const a of j.availability || []) map[a.roomSlug] = a.days?.[0]?.available ?? 0;
        setAvailability(map);
      });

    // Check for Google Hotels redirect params — when user clicks "Book
    // Now" on Google Hotels, they arrive at /book?source=google-hotels
    // &room=deluxe-room. Pre-select that room so they don't have to
    // scroll through the list to find it.
    const params = new URLSearchParams(window.location.search);
    const source = params.get("source");
    const roomSlug = params.get("room");
    if (source === "google-hotels" && roomSlug) {
      // Pre-select 1 unit of the specified room
      setSelectedRooms([{ slug: roomSlug, quantity: 1 }]);
      // Track the Google Hotels source via analytics
      fetch("/api/analytics", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventType: "PAGE_VIEW",
          page: "/book",
          properties: { source: "google-hotels", roomSlug },
        }),
      }).catch(() => {});
      // Clean the URL params (don't keep source/room in the address bar)
      window.history.replaceState(null, "", "/book");
    }
  }, []);""",
    """  const todayISO = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local

  useEffect(() => {
    // Live rooms from the CMS (admin edits reflect immediately).
    fetch("/api/rooms", { cache: "no-store" })
      .then(r => r.json())
      .then(j => {
        if (Array.isArray(j.rooms) && j.rooms.length > 0) setRooms(j.rooms);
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

    // AUDIT FIX: ?room= preselect was gated on source === "google-hotels" —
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
  };""",
    "initial effect",
)

# ── C. date validation ────────────────────────────────────────────────────
rep(
    """  const totalSelectedRooms = selectedRooms.reduce((n, s) => n + s.quantity, 0);
  const hasSelection = totalSelectedRooms > 0;""",
    """  const totalSelectedRooms = selectedRooms.reduce((n, s) => n + s.quantity, 0);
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
            : "";""",
    "date validation",
)

# ── D. pricing fetch catch ────────────────────────────────────────────────
rep(
    """    Promise.all(
      selectedRooms.map(async s => {
        const r = await fetch(`/api/pricing?roomSlug=${s.slug}&checkIn=${checkIn}&checkOut=${checkOut}`);
        const j = await r.json();
        return [s.slug, j];
      })
    ).then(results => {
      if (!active) return;
      const map: Record<string, any> = {};
      for (const [slug, j] of results as any) map[slug] = j;
      setPricingMap(map);
      setCouponResult(null);
    });""",
    """    Promise.all(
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
      });""",
    "pricing fetch catch",
)

# ── E. coupon apply: cap + validated-code tracking ───────────────────────
rep(
    """  const validateCoupon = async () => {
    if (!couponCode || !aggregatePricing) return;
    const r = await fetch("/api/pricing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: couponCode, bookingAmount: aggregatePricing.finalTotal }),
    });
    const j = await r.json();
    setCouponResult(j);
    if (j.valid) toast.success(j.message);
    else toast.error(j.message);
  };""",
    """  const validateCoupon = async () => {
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
  };""",
    "coupon apply",
)

# ── F. submit: date guard ─────────────────────────────────────────────────
rep(
    """  const submit = async () => {
    setCreating(true);""",
    """  const submit = async () => {
    if (!datesValid) {
      toast.error(dateError || "Please pick valid check-in and check-out dates");
      setStep(0);
      return;
    }
    setCreating(true);""",
    "submit date guard",
)

# ── G. demo mode state + Razorpay handler recovery ───────────────────────
rep(
    """        // Check if demo mode - skip Razorpay modal, go straight to booking
        if (order.demo) {
          toast.info(paymentMethod === "RAZORPAY_ADVANCE"
            ? "Demo mode: 20% advance simulated."
            : "Demo mode: Payment simulated. Add Razorpay keys for real payments.");
          await createBookings("pay_demo_" + Math.random().toString(36).slice(2, 14), advanceAmount);
          return;
        }""",
    """        // Check if demo mode - skip Razorpay modal, go straight to booking
        if (order.demo) {
          setDemoMode(true);
          toast.info(paymentMethod === "RAZORPAY_ADVANCE"
            ? "Demo mode: 20% advance simulated."
            : "Demo mode: Payment simulated. Add Razorpay keys for real payments.");
          await createBookings("pay_demo_" + Math.random().toString(36).slice(2, 14), advanceAmount);
          return;
        }""",
    "demo mode state",
)
rep(
    """          handler: async (response: any) => {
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
              toast.error("Payment verification failed. Please contact us.");
              setCreating(false);
              return;
            }
            // 4. Create all the bookings with the verified payment + advance info
            await createBookings(verify.paymentId, advanceAmount);
          },""",
    """          handler: async (response: any) => {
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
                toast.error("Payment verification failed. If money was deducted it will be refunded automatically — please contact us at +91-90908 20208.");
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
          },""",
    "razorpay handler",
)

# ── H. createBookings: coupon only when validated, no client context ─────
rep(
    """    const parentRef = `GD-${Date.now().toString(36).toUpperCase()}`;
    const couponDiscount = couponResult?.valid ? couponResult.discount : 0;
    const couponCodeFinal = couponResult?.valid ? couponCode : undefined;""",
    """    const parentRef = `GD-${Date.now().toString(36).toUpperCase()}`;
    // AUDIT FIX (stale coupon): the CURRENT input text was sent even when it
    // differed from the code that was actually validated — the server then
    // applied a different (or invalid) discount than the screen promised.
    const couponDiscount = couponResult?.valid ? couponResult.discount : 0;
    const couponCodeFinal = couponResult?.valid && validatedCouponCode === couponCode ? couponCode : undefined;""",
    "createBookings coupon",
)
rep(
    """              couponCode: couponCodeFinal,
              // Cart total the coupon was validated against - lets the
              // server apply the minBooking gate to the whole cart rather
              // than this one room (discount itself is recomputed
              // server-side on the real amount).
              couponContextAmount: totalSelectedRooms > 1 && totalFinalAmount > 0 ? totalFinalAmount : undefined,""",
    """              couponCode: couponCodeFinal,
              // (couponContextAmount removed — the server now computes the
              // cart context itself from the payment/parentReference link.)""",
    "remove couponContextAmount",
)
rep(
    """    const newBookings: any[] = [];
    let successCount = 0;
    let firstError: string | null = null;

    for (const sel of selectedRooms) {
      const room = ROOMS.find(r => r.slug === sel.slug);
      if (!room) continue;
      const pricing = pricingMap[sel.slug];
      if (!pricing) continue;""",
    """    const newBookings: any[] = [];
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
      if (!pricing) continue;""",
    "missing pricing guard",
)

# ── I. ROOMS -> rooms everywhere ──────────────────────────────────────────
rep(
    """  const computedGuests = useMemo(() => {
    return selectedRooms.reduce((sum, s) => {
      const room = ROOMS.find(r => r.slug === s.slug);
      return sum + (room?.capacity || 0) * s.quantity;
    }, 0);
  }, [selectedRooms]);""",
    """  const computedGuests = useMemo(() => {
    return selectedRooms.reduce((sum, s) => {
      const room = rooms.find(r => r.slug === s.slug);
      return sum + (room?.capacity || 0) * s.quantity;
    }, 0);
  }, [selectedRooms, rooms]);""",
    "computedGuests",
)
rep("""                  {ROOMS.map((r) => {
                    const av = availability[r.slug];
                    const soldOut = av === 0;""",
    """                  {rooms.map((r) => {
                    const av = roomAvailability(r.slug);
                    const soldOut = av === 0;""",
    "room grid",
)
rep("""                              <button
                                type="button"
                                onClick={() => setRoomQuantity(r.slug, Math.min(qty + 1, Math.min(av || 1, 5)))}
                                disabled={av !== undefined && qty >= av}""",
    """                              <button
                                type="button"
                                onClick={() => setRoomQuantity(r.slug, Math.min(qty + 1, Math.min(av ?? 5, 5)))}
                                disabled={av !== undefined && qty >= av}""",
    "stepper cap",
)
rep("""                      {selectedRooms.map(s => {
                        const r = ROOMS.find(room => room.slug === s.slug);
                        const p = pricingMap[s.slug];""",
    """                      {selectedRooms.map(s => {
                        const r = rooms.find(room => room.slug === s.slug);
                        const p = pricingMap[s.slug];""",
    "breakdown rooms",
)
rep("""                    {selectedRooms.map(s => {
                      const r = ROOMS.find(room => room.slug === s.slug);
                      if (!r) return null;
                      return (
                        <div key={s.slug} className="flex justify-between">""",
    """                    {selectedRooms.map(s => {
                      const r = rooms.find(room => room.slug === s.slug);
                      if (!r) return null;
                      return (
                        <div key={s.slug} className="flex justify-between">""",
    "summary chip rooms",
)
rep("""                    {bookedRoomsSnapshot.map((s, i) => {
                      const r = ROOMS.find(room => room.slug === s.slug);""",
    """                    {bookedRoomsSnapshot.map((s, i) => {
                      const r = rooms.find(room => room.slug === s.slug);""",
    "confirmation rooms",
)

# ── J. date inputs: min attrs + error + Continue gate ─────────────────────
rep(
    """                    <input type="date" value={checkIn} onChange={(e) => setCheckIn(e.target.value)} className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none" />""",
    """                    <input type="date" min={todayISO()} value={checkIn} onChange={(e) => setCheckIn(e.target.value)} className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none" />""",
    "checkin min",
)
rep(
    """                    <input type="date" value={checkOut} onChange={(e) => setCheckOut(e.target.value)} className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none" />""",
    """                    <input type="date" min={checkIn ? checkIn : todayISO()} value={checkOut} onChange={(e) => setCheckOut(e.target.value)} className="mt-1 w-full rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none" />
                    {dateError && <p className="mt-1 text-[10px] font-semibold text-red-300">{dateError}</p>}""",
    "checkout min + error",
)
rep(
    """                  <button
                    onClick={() => setStep(1)}
                    disabled={!hasSelection || !checkIn || !checkOut}
                    className="btn-luxe disabled:opacity-40"
                  >""",
    """                  <button
                    onClick={() => setStep(1)}
                    disabled={!hasSelection || !datesValid}
                    className="btn-luxe disabled:opacity-40"
                  >""",
    "continue gate",
)

# ── K. coupon input clears stale result ───────────────────────────────────
rep(
    """                    <input value={couponCode} onChange={(e) => setCouponCode(e.target.value.toUpperCase())} placeholder="EARLYBIRD10" className="flex-1 rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none" />""",
    """                    <input value={couponCode} onChange={(e) => {
                      const v = e.target.value.toUpperCase();
                      setCouponCode(v);
                      // AUDIT FIX (stale coupon result): editing the code after
                      // Apply kept showing the OLD discount while submit sent
                      // the NEW code — mismatched totals vs the charge.
                      if (couponResult && v !== validatedCouponCode) setCouponResult(null);
                    }} placeholder="EARLYBIRD10" className="flex-1 rounded-lg border border-champagne/15 bg-ink px-3 py-2 text-sm text-ivory focus:border-champagne/40 focus:outline-none" />""",
    "coupon input",
)

# ── L. demo banner: only when actually in demo mode ───────────────────────
rep(
    """                <div className="mt-2 rounded-lg border border-champagne/10 bg-ink/30 p-2 text-[10px] text-ivory/40">
                  ⚠️ Demo mode: No real payment will be charged. Add <code className="text-champagne">RAZORPAY_KEY_ID</code> and <code className="text-champagne">RAZORPAY_KEY_SECRET</code> to <code className="text-champagne">.env</code> for live payments.
                </div>""",
    """                {/* AUDIT FIX: this "no real payment will be charged" warning
                    used to render unconditionally — on the LIVE site every
                    guest read it and doubted the booking was real. */}
                {demoMode && (
                  <div className="mt-2 rounded-lg border border-amber-500/20 bg-amber-500/5 p-2 text-[10px] text-amber-300/80">
                    ⚠️ Demo mode: no real payment will be charged.
                  </div>
                )}""",
    "demo banner",
)

# ── M. confirmation: honest amounts + UTC-safe dates ──────────────────────
rep(
    """                    <p className="flex justify-between border-t border-champagne/10 pt-2"><span>Check-in</span><span className="text-ivory">{new Date(checkIn).toLocaleDateString("en-IN", { day: "numeric", month: "short" })} · 11:30 AM</span></p>
                    <p className="flex justify-between"><span>Check-out</span><span className="text-ivory">{new Date(checkOut).toLocaleDateString("en-IN", { day: "numeric", month: "short" })} · 11:00 AM</span></p>
                    <p className="flex justify-between"><span>Guests</span><span className="text-ivory">{guests}</span></p>
                    <p className="flex justify-between"><span>Amount Paid</span><span className="text-gold-foil">₹{bookings.reduce((sum, b) => sum + (b.pricing?.finalAmount || 0), 0).toLocaleString("en-IN")}</span></p>""",
    """                    <p className="flex justify-between border-t border-champagne/10 pt-2"><span>Check-in</span><span className="text-ivory">{new Date(`${checkIn}T00:00:00.000Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" })} · 11:30 AM</span></p>
                    <p className="flex justify-between"><span>Check-out</span><span className="text-ivory">{new Date(`${checkOut}T00:00:00.000Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" })} · 11:00 AM</span></p>
                    <p className="flex justify-between"><span>Guests</span><span className="text-ivory">{guests}</span></p>
                    {/* AUDIT FIX: "Amount Paid" used to show the FULL booking
                        value even when only a 20% advance was charged (and
                        the full amount for Pay-at-Hotel). */}
                    <p className="flex justify-between"><span>Amount Paid</span><span className="text-gold-foil">{paymentMethod === "COD" ? "Pay at hotel" : `₹${bookings.reduce((sum, b) => sum + (b.payment?.advanceAmount ?? (b.payment?.status === "CAPTURED" ? (b.pricing?.finalAmount || 0) : 0)), 0).toLocaleString("en-IN")}`}</span></p>""",
    "confirmation amounts",
)

open(P, "w", encoding="utf-8").write(src)
print("ALL GUESTBOOKING PATCHES APPLIED")
