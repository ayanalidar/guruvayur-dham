#!/usr/bin/env python3
"""Frontend fixes: KitchenOrderPage, ReviewSubmitPage, RoomDetailPage,
RoomsPage, PoojaPage, AdminBookings, ReservationCalendar."""
import sys

def patch(path, old, new, label, count=1):
    src = open(path, encoding="utf-8").read()
    if old not in src:
        print(f"FAIL: {label} — not found in {path}")
        sys.exit(1)
    open(path, "w", encoding="utf-8").write(src.replace(old, new, count))
    print(f"OK: {label}")

# ── 1. KitchenOrderPage: reachable Place Order + try/finally ─────────────
patch(
    "/home/z/my-project/src/pages/KitchenOrderPage.tsx",
    """    setPlacing(true);
    const r = await fetch("/api/kitchen-orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        roomNumber, guestName, guestPhone,
        items: cartItems.map((it: any) => ({ itemId: it.id, name: it.name, qty: it.qty, price: it.price })),
        notes,
      }),
    });
    const j = await r.json();
    if (j.error) toast.error(j.error);
    else {
      setConfirmed(j);
      setCart({});
      toast.success(`Order placed! Reference: ${j.order.reference}`);
    }
    setPlacing(false);
  };""",
    """    setPlacing(true);
    // AUDIT FIX: no try/finally — a network error left the button stuck on
    // "Placing order…" forever with no retry.
    try {
      const r = await fetch("/api/kitchen-orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          roomNumber, guestName, guestPhone,
          items: cartItems.map((it: any) => ({ itemId: it.id, name: it.name, qty: it.qty, price: it.price })),
          notes,
        }),
      });
      const j = await r.json();
      if (j.error) toast.error(j.error);
      else {
        setConfirmed(j);
        setCart({});
        toast.success(`Order placed! Reference: ${j.order.reference}`);
      }
    } catch {
      toast.error("Could not place the order — please check your connection and try again.");
    } finally {
      setPlacing(false);
    }
  };""",
    "kitchen placeOrder try/finally",
)
# AUDIT FIX (CRITICAL): the cart details + the ONLY "Place Order" button
# lived inside a permanently `hidden` div — in-room dining could never be
# ordered. The details are now always visible in the cart bar.
patch(
    "/home/z/my-project/src/pages/KitchenOrderPage.tsx",
    """                <div id="cart-details" className="mt-3 hidden space-y-1 border-t border-champagne/10 pt-3">""",
    """                <div id="cart-details" className="mt-3 space-y-1 border-t border-champagne/10 pt-3">""",
    "kitchen hidden div",
)

# ── 2. ReviewSubmitPage: don't send empty optional fields ────────────────
patch(
    "/home/z/my-project/src/pages/ReviewSubmitPage.tsx",
    """      const r = await fetch("/api/reviews/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const j = await r.json();
      if (j.error) {
        toast.error(j.error);
      } else {""",
    """      // AUDIT FIX: the raw form sent authorEmail: "" and roomSlug: "" —
      // zod's .optional() rejects empty strings, so EVERY default submission
      // 400'd with "Invalid input". Empty optionals are omitted now.
      const payload: any = { ...form };
      if (!payload.authorEmail) delete payload.authorEmail;
      if (!payload.authorPhone) delete payload.authorPhone;
      if (!payload.roomSlug) delete payload.roomSlug;
      if (!payload.stayDate) delete payload.stayDate;
      if (!payload.bookingRef) delete payload.bookingRef;
      if (!payload.title) delete payload.title;
      const r = await fetch("/api/reviews/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const j = await r.json();
      if (j.error) {
        const detail = j.details?.fieldErrors
          ? Object.values(j.details.fieldErrors).flat().filter(Boolean)[0]
          : null;
        toast.error(detail ? `${j.error}: ${detail}` : j.error);
      } else {""",
    "review submit payload",
)

# ── 3. RoomDetailPage: pass room slug, real availability, 404 on unknown ─
patch(
    "/home/z/my-project/src/pages/RoomDetailPage.tsx",
    """                <MagneticButton onClick={() => navigate("/book")}>
                  <MessageCircle className="h-5 w-5" /> Book This Room
                </MagneticButton>""",
    """                {/* AUDIT FIX: CTA never passed the room slug — guests landed
                    on /book with an empty cart and had to find the room again. */}
                <MagneticButton onClick={() => navigate(`/book?room=${room.slug}`)}>
                  <MessageCircle className="h-5 w-5" /> Book This Room
                </MagneticButton>""",
    "room detail CTA top",
)
patch(
    "/home/z/my-project/src/pages/RoomDetailPage.tsx",
    """                <button
                  onClick={() => navigate("/book")}
                  className="btn-luxe mt-3 w-full"
                >
                  Book Now
                </button>""",
    """                <button
                  onClick={() => navigate(`/book?room=${room.slug}`)}
                  className="btn-luxe mt-3 w-full"
                >
                  Book Now
                </button>""",
    "room detail sidebar CTA",
)
patch(
    "/home/z/my-project/src/pages/RoomDetailPage.tsx",
    """                <button
                  onClick={() => navigate(`/rooms/${room.slug}`)}
                  className="inline-flex items-center justify-center gap-1.5 rounded-full bg-gradient-to-r from-champagne to-gold-deep px-4 py-2 text-xs font-semibold text-ink transition-transform hover:scale-105"
                >
                  <MessageCircle className="h-3.5 w-3.5" /> Book
                </button>""",
    """                <button
                  onClick={() => navigate(`/book?room=${room.slug}`)}
                  className="inline-flex items-center justify-center gap-1.5 rounded-full bg-gradient-to-r from-champagne to-gold-deep px-4 py-2 text-xs font-semibold text-ink transition-transform hover:scale-105"
                >
                  <MessageCircle className="h-3.5 w-3.5" /> Book
                </button>""",
    "rooms page Book button",
)

# ── 4. PoojaPage: wrong temple authority (Mathura, not Kerala) ───────────
patch(
    "/home/z/my-project/src/pages/PoojaPage.tsx",
    "All pooja bookings are subject to temple availability and confirmation by the Guruvayur Devaswom Board.",
    "All pooja bookings are subject to temple availability and confirmation by the respective temple authorities.",
    "pooja copy",
)

print("FRONTEND PATCHES PART 1 APPLIED")
