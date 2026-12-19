#!/usr/bin/env bash
# ============================================================================
# End-to-end test battery for the booking/payment fixes (phase-aware).
# Restarts the dev server between guest-booking phases so the in-memory
# rate limiter (5/min) doesn't reject legitimate test traffic.
# ============================================================================
BASE="http://localhost:3100"
STAFF_COOKIE="Cookie: session_token=test-staff-token-123"
DBQ="node scripts/dbq.js"
FAILS=0
GUEST_REQUESTS=0

restart_server() {
  pkill -f "next dev" 2>/dev/null
  sleep 2
  (DATABASE_URL="postgresql://postgres:postgres@localhost:5433/guruvayur_test" npx next dev -p 3100 > /tmp/next-dev.log 2>&1 &)
  for i in $(seq 1 40); do
    sleep 2
    H1=$(curl -sS --max-time 5 -o /dev/null -w "%{http_code}" $BASE/api/health 2>/dev/null)
    if [ "$H1" = "200" ]; then
      sleep 1
      H2=$(curl -sS --max-time 5 -o /dev/null -w "%{http_code}" $BASE/api/health 2>/dev/null)
      if [ "$H2" = "200" ]; then sleep 1; return 0; fi
    fi
  done
  echo "WARN server restart timed out"
}

check() { if [ "$2" = "$3" ]; then echo "PASS  $1"; else echo "FAIL  $1 (expected: $2, got: $3)"; FAILS=$((FAILS+1)); fi; }

reset_db() { # wipe transactional tables (children FIRST - Invoice/SyncLog have FKs to Booking)
  $DBQ "DELETE FROM \"Invoice\"; DELETE FROM \"SyncLog\"; DELETE FROM \"Booking\"; DELETE FROM \"Availability\"; DELETE FROM \"WaitingList\"; DELETE FROM \"Reminder\"; DELETE FROM \"ReviewRequest\"; DELETE FROM \"Notification\"; DELETE FROM \"Customer\";" > /dev/null 2>&1
}

reset_db  # clean slate for this run
contains() { if grep -q "$2" "$3"; then echo "PASS  $1"; else echo "FAIL  $1 (missing: $2)"; FAILS=$((FAILS+1)); fi; }

TODAY=$(date -u +%F)
FUTURE=$(date -u -d "+30 days" +%F)
FUTURE2=$(date -u -d "+31 days" +%F)
FAR=$(date -u -d "+90 days" +%F)
FAR2=$(date -u -d "+91 days" +%F)

gb() { # gb <outfile> <json> - guest-booking request with rate-limit awareness
  # NOTE: call as `gb file json; R=$GUEST_STATUS` (NOT via $()) so the
  # GUEST_REQUESTS counter persists across calls.
  GUEST_REQUESTS=$((GUEST_REQUESTS+1))
  if [ $GUEST_REQUESTS -gt 4 ]; then restart_server; GUEST_REQUESTS=1; fi
  GUEST_STATUS=$(curl -sS --max-time 90 -o "$1" -w "%{http_code}" -X POST -H "Content-Type: application/json" -d "$2" $BASE/api/guest-booking)
}

echo "=========== A. VALIDATION (guest-booking) ==========="
gb /tmp/t.json '{invalid json'
R=$GUEST_STATUS
check "A1 invalid JSON -> 400" 400 "$R"

gb /tmp/t.json "{\"roomSlug\":\"deluxe-room\",\"guestName\":\"AUDIT\",\"guestPhone\":\"9999999999\",\"checkIn\":\"$FUTURE\",\"checkOut\":\"$FUTURE2\",\"paymentMethod\":\"RAZORPAY_ADVANCE\"}"
R=$GUEST_STATUS
check "A2 missing paymentId -> 400 (free-booking bypass)" 400 "$R"
contains "A2b error mentions paymentId" "paymentId required" /tmp/t.json

gb /tmp/t.json "{\"roomSlug\":\"deluxe-room\",\"guestName\":\"AUDIT\",\"guestPhone\":\"9999999999\",\"checkIn\":\"2020-01-01\",\"checkOut\":\"2020-01-02\",\"paymentMethod\":\"RAZORPAY_ADVANCE\",\"paymentId\":\"pay_test_x1\"}"
R=$GUEST_STATUS
check "A3 past check-in -> 400" 400 "$R"
contains "A3b error mentions past" "past" /tmp/t.json

gb /tmp/t.json "{\"roomSlug\":\"deluxe-room\",\"guestName\":\"AUDIT\",\"guestPhone\":\"9999999999\",\"checkIn\":\"$FUTURE\",\"checkOut\":\"$FUTURE\",\"paymentMethod\":\"RAZORPAY_ADVANCE\",\"paymentId\":\"pay_test_x1\"}"
R=$GUEST_STATUS
check "A4 same-day checkout -> 400" 400 "$R"

gb /tmp/t.json "{\"roomSlug\":\"deluxe-room\",\"guestName\":\"AUDIT\",\"guestPhone\":\"9999999999\",\"checkIn\":\"$FUTURE\",\"checkOut\":\"$FUTURE2\",\"guests\":5,\"paymentMethod\":\"RAZORPAY_ADVANCE\",\"paymentId\":\"pay_test_x1\"}"
R=$GUEST_STATUS
check "A5 guests over capacity -> 400" 400 "$R"
contains "A5b mentions capacity" "accommodates up to" /tmp/t.json

gb /tmp/t.json "{\"roomSlug\":\"deluxe-room\",\"guestName\":\"AUDIT\",\"guestPhone\":\"9999999999\",\"checkIn\":\"$FUTURE\",\"checkOut\":\"$(date -u -d '+61 days' +%F)\",\"paymentMethod\":\"RAZORPAY_ADVANCE\",\"paymentId\":\"pay_test_x1\"}"
R=$GUEST_STATUS
check "A6 >30 nights -> 400" 400 "$R"

gb /tmp/t.json "{\"roomSlug\":\"no-such-room\",\"guestName\":\"AUDIT\",\"guestPhone\":\"9999999999\",\"checkIn\":\"$FUTURE\",\"checkOut\":\"$FUTURE2\",\"paymentMethod\":\"RAZORPAY_ADVANCE\",\"paymentId\":\"pay_test_x1\"}"
R=$GUEST_STATUS
check "A7 unknown room -> 404" 404 "$R"

echo "=========== B. DEMO HAPPY PATH ==========="
gb /tmp/t-happy.json "{\"roomSlug\":\"deluxe-room\",\"guestName\":\"Happy Guest\",\"guestPhone\":\"9800000001\",\"guestEmail\":\"happy@test.local\",\"checkIn\":\"$FAR\",\"checkOut\":\"$FAR2\",\"guests\":2,\"paymentMethod\":\"RAZORPAY_ADVANCE\",\"paymentId\":\"pay_test_happy1\"}"
R=$GUEST_STATUS
check "B1 demo booking -> 200" 200 "$R"
contains "B1b real paymentId echoed" "pay_test_happy1" /tmp/t-happy.json
node -e "
const j = require('/tmp/t-happy.json');
const ok1 = j.booking && j.booking.status === 'CONFIRMED';
const adv = j.booking && j.booking.advanceAmount;
const amt = j.booking && j.booking.amount;
const expAdv = Math.round(amt * 0.2);
console.log((ok1 ? 'PASS' : 'FAIL') + '  B1c booking CONFIRMED (got ' + (j.booking && j.booking.status) + ')');
console.log((adv === expAdv ? 'PASS' : 'FAIL') + '  B1d server-computed advance = 20% (' + adv + ' vs ' + expAdv + ')');
if (ok1 && adv === expAdv) process.exit(0); else process.exit(1);
" || FAILS=$((FAILS+2))

echo "=========== C. AVAILABILITY API (full range + booking state) ==========="
R=$(curl -sS --max-time 30 -o /tmp/t-avail.json -w "%{http_code}" "$BASE/api/availability?roomSlug=deluxe-room&days=95")
check "C1 availability -> 200" 200 "$R"
node -e "
const j = require('/tmp/t-avail.json');
const a = j.availability;
const daysOk = a.days.length === 95;
const firstOk = a.days[0].date === new Date().toISOString().slice(0,10);
const farDay = a.days.find(d => d.date === '$FAR');
const soldOk = farDay && farDay.available === 0 && farDay.isAvailable === false;
const far2Day = a.days.find(d => d.date === '$FAR2');
const openOk = far2Day && far2Day.available === 1;
console.log((daysOk ? 'PASS' : 'FAIL') + '  C2 full 95-day range returned (got ' + a.days.length + ')');
console.log((firstOk ? 'PASS' : 'FAIL') + '  C3 range starts today');
console.log((soldOk ? 'PASS' : 'FAIL') + '  C4 booked night shows 0 available');
console.log((openOk ? 'PASS' : 'FAIL') + '  C5 never-booked night shows full availability (got ' + (far2Day && far2Day.available) + ')');
if (daysOk && firstOk && soldOk && openOk) process.exit(0); else process.exit(1);
" || FAILS=$((FAILS+4))

echo "=========== D. SOLD OUT + WAITLIST ==========="
gb /tmp/t-sold.json "{\"roomSlug\":\"deluxe-room\",\"guestName\":\"Second Guest\",\"guestPhone\":\"9800000002\",\"checkIn\":\"$FAR\",\"checkOut\":\"$FAR2\",\"paymentMethod\":\"RAZORPAY_ADVANCE\",\"paymentId\":\"pay_test_sold1\"}"
R=$GUEST_STATUS
check "D1 last unit already taken -> 409" 409 "$R"
contains "D1b ROOM_SOLD_OUT" "ROOM_SOLD_OUT" /tmp/t-sold.json
contains "D1c waitlist entry created" "waitlistId" /tmp/t-sold.json
AVAIL=$($DBQ "SELECT available FROM \"Availability\" WHERE date='$FAR';" 2>/dev/null)
check "D1d availability still 0 (not negative)" 0 "$AVAIL"

echo "=========== E. CONCURRENT OVERBOOKING (the big one) ==========="
reset_db
restart_server; GUEST_REQUESTS=0
sleep 2  # let the fresh server settle before the concurrent burst
curl -sS --max-time 90 -o /tmp/t-c1.json -X POST -H "Content-Type: application/json" \
  -d "{\"roomSlug\":\"deluxe-room\",\"guestName\":\"Racer A\",\"guestPhone\":\"9800000003\",\"checkIn\":\"$FAR\",\"checkOut\":\"$FAR2\",\"paymentMethod\":\"RAZORPAY_ADVANCE\",\"paymentId\":\"pay_test_raceA\"}" $BASE/api/guest-booking &
PID1=$!
curl -sS --max-time 90 -o /tmp/t-c2.json -X POST -H "Content-Type: application/json" \
  -d "{\"roomSlug\":\"deluxe-room\",\"guestName\":\"Racer B\",\"guestPhone\":\"9800000004\",\"checkIn\":\"$FAR\",\"checkOut\":\"$FAR2\",\"paymentMethod\":\"RAZORPAY_ADVANCE\",\"paymentId\":\"pay_test_raceB\"}" $BASE/api/guest-booking &
PID2=$!
wait $PID1 $PID2
C1=$(grep -c '"booking"' /tmp/t-c1.json || true)
C2=$(grep -c '"booking"' /tmp/t-c2.json || true)
if { [ "$C1" = "1" ] && [ "$C2" = "0" ]; } || { [ "$C1" = "0" ] && [ "$C2" = "1" ]; }; then
  echo "PASS  E1 exactly ONE concurrent booking won (c1=$C1 c2=$C2)"
else
  echo "FAIL  E1 concurrent booking race (c1=$C1 c2=$C2)"; FAILS=$((FAILS+1))
fi
AVAIL=$($DBQ "SELECT available FROM \"Availability\" WHERE date='$FAR';" 2>/dev/null)
check "E2 availability never negative (0)" 0 "$AVAIL"
NB=$($DBQ "SELECT COUNT(*) FROM \"Booking\";" 2>/dev/null)
check "E3 exactly 1 booking row" 1 "$NB"
NW=$($DBQ "SELECT COUNT(*) FROM \"WaitingList\";" 2>/dev/null)
check "E4 loser got waitlisted" 1 "$NW"

echo "=========== F. AUTH (money endpoints locked) ==========="
R=$(curl -sS --max-time 30 -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" \
  -d "{\"roomSlug\":\"deluxe-room\",\"guestName\":\"X\",\"guestPhone\":\"9999999999\",\"checkIn\":\"$FUTURE\",\"checkOut\":\"$FUTURE2\"}" $BASE/api/bookings)
check "F1 POST /api/bookings unauthenticated -> 401" 401 "$R"
R=$(curl -sS --max-time 30 -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" \
  -d "{\"roomSlug\":\"deluxe-room\",\"guestName\":\"X\",\"guestPhone\":\"9999999999\",\"checkIn\":\"$FUTURE\",\"checkOut\":\"$FUTURE2\"}" $BASE/api/walkin)
check "F2 POST /api/walkin unauthenticated -> 401" 401 "$R"
R=$(curl -sS --max-time 30 -o /dev/null -w "%{http_code}" -X PATCH -H "Content-Type: application/json" -d "{\"id\":\"x\",\"status\":\"CANCELLED\"}" $BASE/api/bookings)
check "F3 PATCH /api/bookings unauthenticated -> 401" 401 "$R"
R=$(curl -sS --max-time 30 -o /dev/null -w "%{http_code}" -X DELETE "$BASE/api/bookings?id=x")
check "F4 DELETE /api/bookings unauthenticated -> 401" 401 "$R"
R=$(curl -sS --max-time 30 -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" -d "{\"bookingId\":\"x\",\"reason\":\"test\"}" $BASE/api/refund)
check "F5 POST /api/refund unauthenticated -> 401" 401 "$R"

echo "=========== G. STAFF FLOWS ==========="
R=$(curl -sS --max-time 90 -o /tmp/t-walkin.json -w "%{http_code}" -X POST -H "Content-Type: application/json" -H "$STAFF_COOKIE" \
  -d "{\"roomSlug\":\"deluxe-room\",\"guestName\":\"Walkin Guest\",\"guestPhone\":\"9800000005\",\"checkIn\":\"$FUTURE\",\"checkOut\":\"$FUTURE2\"}" $BASE/api/walkin)
check "G1 walk-in with staff session -> 200" 200 "$R"
node -e "
const j = require('/tmp/t-walkin.json');
const ok = j.booking && j.booking.amount === 2800 && j.booking.nights === 1;
console.log((ok ? 'PASS' : 'FAIL') + '  G1b walk-in dynamic price (2800 x 1 = ' + (j.booking && j.booking.amount) + ')');
if (ok) process.exit(0); else process.exit(1);
" || FAILS=$((FAILS+1))
AVAIL=$($DBQ "SELECT available FROM \"Availability\" WHERE date='$FUTURE';" 2>/dev/null)
check "G1c availability decremented (0)" 0 "$AVAIL"

WALKIN_ID=$(node -e "const j=require('/tmp/t-walkin.json');console.log(j.booking.id)")
R=$(curl -sS --max-time 90 -o /tmp/t-cancel.json -w "%{http_code}" -X PATCH -H "Content-Type: application/json" -H "$STAFF_COOKIE" \
  -d "{\"id\":\"$WALKIN_ID\",\"status\":\"CANCELLED\"}" $BASE/api/bookings)
check "G2 PATCH -> CANCELLED -> 200" 200 "$R"
AVAIL=$($DBQ "SELECT available FROM \"Availability\" WHERE date='$FUTURE';" 2>/dev/null)
check "G2b availability RESTORED (1)" 1 "$AVAIL"
STATUS=$($DBQ "SELECT status FROM \"Booking\" WHERE id='$WALKIN_ID';" 2>/dev/null)
check "G2c booking status CANCELLED" "CANCELLED" "$STATUS"
contains "G2d cancellation info in response" "cancellation" /tmp/t-cancel.json

R=$(curl -sS --max-time 30 -o /dev/null -w "%{http_code}" -X PATCH -H "Content-Type: application/json" -H "$STAFF_COOKIE" \
  -d "{\"id\":\"$WALKIN_ID\",\"status\":\"CHECKED_IN\"}" $BASE/api/bookings)
check "G3 CANCELLED -> CHECKED_IN -> 400" 400 "$R"

R=$(curl -sS --max-time 90 -o /tmp/t-staffb.json -w "%{http_code}" -X POST -H "Content-Type: application/json" -H "$STAFF_COOKIE" \
  -d "{\"roomSlug\":\"deluxe-room\",\"guestName\":\"Staff Made\",\"guestPhone\":\"9800000006\",\"checkIn\":\"$FUTURE\",\"checkOut\":\"$FUTURE2\"}" $BASE/api/bookings)
check "G4 staff booking -> 200" 200 "$R"
STAFFB_ID=$(node -e "const j=require('/tmp/t-staffb.json');console.log(j.booking.id)")
AVAIL=$($DBQ "SELECT available FROM \"Availability\" WHERE date='$FUTURE';" 2>/dev/null)
check "G4b availability decremented (0)" 0 "$AVAIL"
R=$(curl -sS --max-time 90 -o /tmp/t-del.json -w "%{http_code}" -X DELETE -H "$STAFF_COOKIE" "$BASE/api/bookings?id=$STAFFB_ID")
check "G5 DELETE booking -> 200" 200 "$R"
AVAIL=$($DBQ "SELECT available FROM \"Availability\" WHERE date='$FUTURE';" 2>/dev/null)
check "G5b availability restored (1)" 1 "$AVAIL"
GONE=$($DBQ "SELECT COUNT(*) FROM \"Booking\" WHERE id='$STAFFB_ID';" 2>/dev/null)
check "G5c booking deleted" 0 "$GONE"

# G6: cancel -> restore (CANCELLED -> CONFIRMED re-blocks availability)
R=$(curl -sS --max-time 90 -o /tmp/t-restore.json -w "%{http_code}" -X PATCH -H "Content-Type: application/json" -H "$STAFF_COOKIE" \
  -d "{\"id\":\"$WALKIN_ID\",\"status\":\"CONFIRMED\"}" $BASE/api/bookings)
check "G6 CANCELLED -> CONFIRMED -> 200" 200 "$R"
AVAIL=$($DBQ "SELECT available FROM \"Availability\" WHERE date='$FUTURE';" 2>/dev/null)
check "G6b availability re-blocked (0)" 0 "$AVAIL"

echo "=========== H. RAZORPAY ENDPOINTS ==========="
R=$(curl -sS --max-time 30 -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" -d '{"amount":100.5}' $BASE/api/razorpay/create-order)
check "H1 float amount -> 400" 400 "$R"
R=$(curl -sS --max-time 30 -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" -d '{"amount":99}' $BASE/api/razorpay/create-order)
check "H2 below minimum -> 400" 400 "$R"
R=$(curl -sS --max-time 30 -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" -d '{"amount":999999999999}' $BASE/api/razorpay/create-order)
check "H3 absurd amount -> 400" 400 "$R"
R=$(curl -sS --max-time 30 -o /tmp/t-order.json -w "%{http_code}" -X POST -H "Content-Type: application/json" -d '{"amount":280000}' $BASE/api/razorpay/create-order)
check "H4 valid amount -> 200 (demo)" 200 "$R"
contains "H4b demo order returned" "\"demo\":true" /tmp/t-order.json
R=$(curl -sS --max-time 30 -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" -d 'not json' $BASE/api/razorpay/verify)
check "H5 verify invalid JSON -> 400" 400 "$R"

echo "=========== I. REFUND ROUTE (manual-action path, no keys) ==========="
R=$(curl -sS --max-time 90 -o /tmp/t-refund.json -w "%{http_code}" -X POST -H "Content-Type: application/json" -H "$STAFF_COOKIE" \
  -d "{\"bookingId\":\"$WALKIN_ID\",\"reason\":\"test refund\"}" $BASE/api/refund)
check "I1 refund on confirmed walk-in (no online payment) -> 200" 200 "$R"
node -e "
const j = require('/tmp/t-refund.json');
const r = j.refund || {};
const ok = r.paidAmount === 0 && r.amount === 0 && (r.status === 'NOT_APPLICABLE' || r.status === undefined);
console.log((ok ? 'PASS' : 'FAIL') + '  I1b nothing to refund online (paid ' + r.paidAmount + ', status ' + r.status + ')');
if (ok) process.exit(0); else process.exit(1);
" || FAILS=$((FAILS+1))
AVAIL=$($DBQ "SELECT available FROM \"Availability\" WHERE date='$FUTURE';" 2>/dev/null)
check "I1c walk-in night released" 1 "$AVAIL"

restart_server; GUEST_REQUESTS=0
PAID_CI=$(date -u -d "+45 days" +%F); PAID_CO=$(date -u -d "+46 days" +%F)
gb /tmp/t-paid.json "{\"roomSlug\":\"deluxe-room\",\"guestName\":\"Paid Guest\",\"guestPhone\":\"9800000007\",\"checkIn\":\"$PAID_CI\",\"checkOut\":\"$PAID_CO\",\"paymentMethod\":\"RAZORPAY_ADVANCE\",\"paymentId\":\"pay_test_refund1\"}"
R=$GUEST_STATUS
check "I2 paid demo booking -> 200" 200 "$R"
PAID_ID=$(node -e "try{const j=require('/tmp/t-paid.json');console.log(j.booking.id)}catch{console.log('')}")
R=$(curl -sS --max-time 90 -o /tmp/t-refund2.json -w "%{http_code}" -X POST -H "Content-Type: application/json" -H "$STAFF_COOKIE" \
  -d "{\"bookingId\":\"$PAID_ID\",\"reason\":\"guest cancelled\"}" $BASE/api/refund)
check "I3 refund route -> 200" 200 "$R"
node -e "
const j = require('/tmp/t-refund2.json');
const r = j.refund || {};
const okPaid = r.paidAmount === 560;
const okAmt = r.amount === 504;
const okStatus = r.status === 'SKIPPED_NO_KEYS' || r.status === 'MANUAL_ACTION_REQUIRED';
console.log((okPaid ? 'PASS' : 'FAIL') + '  I3b refund based on PAID amount 560 (got ' + r.paidAmount + ')');
console.log((okAmt ? 'PASS' : 'FAIL') + '  I3c 90% of paid = 504 (got ' + r.amount + ')');
console.log((okStatus ? 'PASS' : 'FAIL') + '  I3d refund status flags manual handling (got ' + r.status + ')');
if (okPaid && okAmt && okStatus) process.exit(0); else process.exit(1);
" || FAILS=$((FAILS+3))
AVAIL=$($DBQ "SELECT available FROM \"Availability\" WHERE date='$PAID_CI';" 2>/dev/null)
check "I3e availability restored after refund-cancel" 1 "$AVAIL"
URGENT=$($DBQ "SELECT COUNT(*) FROM \"Notification\" WHERE subject LIKE '%ACTION REQUIRED%' OR body LIKE '%manually%';" 2>/dev/null)
if [ "${URGENT:-0}" -ge 1 ] 2>/dev/null; then echo "PASS  I3f staff notified of manual refund ($URGENT row)"; else echo "FAIL  I3f staff notified of manual refund ($URGENT rows)"; FAILS=$((FAILS+1)); fi

echo ""
echo "============================================"
echo "RESULT: $FAILS failure(s)"
exit $FAILS
