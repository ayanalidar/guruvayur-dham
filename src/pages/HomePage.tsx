"use client";

import { useRef, useState, useEffect } from "react";
import Image from "next/image";
import { motion, useMotionValue, useSpring, useTransform, useInView } from "framer-motion";
import { ChevronRight, Star, ArrowUpRight, MapPin, Sparkles, Quote, Phone, Route, Clock, CalendarDays, Wand2, CheckCircle2 } from "lucide-react";
import {
  TRUST_BADGES,
  WHY_CHOOSE_US,
  ROOMS,
  DARSHAN_CARDS,
  POOJAS,
  TESTIMONIALS,
  SITE,
  formatINR,
  waLink,
} from "@/lib/site-data";
import { useHashRoute } from "@/lib/router";
import { getIcon } from "@/components/site/icon-map";
import {
  GoldFoilText,
  MandalaDivider,
  FloatingDiyas,
  OmWatermark,
  MagneticButton,
  CountUp,
  TiltCard,
  Marquee,
  ImageReveal,
  SectionHeader,
} from "@/components/site/visuals";
import TempleTimingsWidget from "@/components/site/TempleTimingsWidget";
import ReviewsWidget from "@/components/site/ReviewsWidget";
import { useI18n } from "@/lib/i18n/context";
import { useContent, useCMSList, onCMSInvalidate, type Pooja as CMSPooja } from "@/lib/use-cms";
import { fetchRooms } from "@/lib/api-client";

export default function HomePage() {
  const { navigate } = useHashRoute();
  const { t } = useI18n();

  return (
    <div className="animate-page-reveal">
      <Hero />
      <MarqueeStrip />
      <TempleTimingsWidget />
      <WhyChooseUs />
      <RoomPreviews />
      <PlannerCard />
      <PlanDarshan />
      <PoojaPreview />
      <ReviewsWidget />
      <Testimonials />
      <AboutTeaser />
      <FinalCTA />
    </div>
  );
}

/* ============ HERO · 3D TILT CARDS ============ */
function Hero() {
  const { navigate } = useHashRoute();
  // AUDIT FIX (R3): the hero was fully hardcoded — the seeded hero.* CMS
  // blocks (eyebrow/headline/highlight/subheadline/bgImage) and their
  // edits in /admin/content never reached the homepage.
  const { get } = useContent();
  const containerRef = useRef<HTMLDivElement>(null);
  const mx = useMotionValue(0);
  const my = useMotionValue(0);
  const rotX = useSpring(useTransform(my, [-0.5, 0.5], [8, -8]), { stiffness: 200, damping: 20 });
  const rotY = useSpring(useTransform(mx, [-0.5, 0.5], [-12, 12]), { stiffness: 200, damping: 20 });

  const onMove = (e: React.MouseEvent) => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    mx.set((e.clientX - rect.left) / rect.width - 0.5);
    my.set((e.clientY - rect.top) / rect.height - 0.5);
  };
  const onLeave = () => {
    mx.set(0);
    my.set(0);
  };

  return (
    <section className="relative flex min-h-[100svh] items-center overflow-hidden bg-ink">
      {/* Background image with Ken Burns */}
      <div className="absolute inset-0 -z-10">
        <div className="absolute inset-0 animate-kenburns">
          <Image
            src={get("hero.bgImage", "https://images.unsplash.com/photo-1542810634-71277d95dcbb?w=1920&h=1280&fit=crop")}
            alt="Shri Krishna Janmabhoomi temple at golden hour"
            fill
            priority
            sizes="100vw"
            className="object-cover photo-cinematic-strong"
          />
        </div>
        <div className="absolute inset-0 bg-gradient-to-r from-ink via-ink/85 to-ink/40" />
        <div className="absolute inset-0 bg-gradient-to-t from-ink via-transparent to-ink/40" />
      </div>

      {/* Floating diya particles */}
      <FloatingDiyas count={18} />

      {/* Decorative Om */}
      <OmWatermark className="right-[-4rem] top-1/4" size="22rem" />

      <div className="container-x relative z-10 grid items-center gap-12 py-28 lg:grid-cols-2 lg:gap-8">
        {/* Left · text content */}
        <div>
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.6 }}
            className="inline-flex items-center gap-2 rounded-full border border-champagne/25 bg-ink-soft/50 px-4 py-2 text-[11px] font-semibold uppercase tracking-[0.22em] text-champagne backdrop-blur-md"
          >
            <span className="h-1.5 w-1.5 animate-diya rounded-full bg-saffron" />
            {get("hero.eyebrow", "Stay · Pooja · Blessing · Since 2020")}
          </motion.div>

          <motion.h1
            initial={{ opacity: 0, x: -40 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.7, delay: 0.1 }}
            className="mt-6 font-serif text-[2.5rem] leading-[1.05] tracking-tight text-ivory sm:text-6xl lg:text-[4.5rem]"
            style={{ fontVariationSettings: '"opsz" 144, "SOFT" 50' }}
          >
            {get("hero.headline", "Where Your Stay")}
            <br />
            Becomes Part of the <GoldFoilText>{get("hero.headlineHighlight", "Journey")}</GoldFoilText>
          </motion.h1>

          <motion.p
            initial={{ opacity: 0, x: -40 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.7, delay: 0.2 }}
            className="mt-6 max-w-xl text-base leading-relaxed text-ivory/80 sm:text-lg"
          >
            {get(
              "hero.subheadline",
              "Guruvayur Dham is a premium pilgrimage stay in Mathura, created for travellers seeking comfort, serenity and thoughtful hospitality while experiencing the sacred land.",
            )}
          </motion.p>

          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.6, delay: 0.35 }}
            className="mt-8 flex flex-wrap gap-3"
          >
            <MagneticButton
              onClick={() => navigate("/book")}
            >
              Book Now <ChevronRight className="h-4 w-4" />
            </MagneticButton>
            <MagneticButton variant="ghost" onClick={() => navigate("/rooms")}>
              View Rooms <ArrowUpRight className="h-4 w-4" />
            </MagneticButton>
          </motion.div>

          {/* Trust badges */}
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.6, delay: 0.5 }}
            className="mt-10 flex flex-wrap items-center gap-x-6 gap-y-3"
          >
            {TRUST_BADGES.map((b, i) => {
              const Icon = getIcon(b.icon);
              return (
                <div key={i} className="flex items-center gap-2 text-sm font-medium text-ivory/90">
                  <span className="grid h-8 w-8 place-items-center rounded-full border border-champagne/20 bg-ink-soft/50 backdrop-blur-sm">
                    <Icon className="h-4 w-4 text-champagne" />
                  </span>
                  {b.text}
                </div>
              );
            })}
          </motion.div>
        </div>

        {/* Right · 3D tilt image cards */}
        <motion.div
          ref={containerRef}
          onMouseMove={onMove}
          onMouseLeave={onLeave}
          initial={{ opacity: 0, scale: 0.9 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.8, delay: 0.3 }}
          className="relative hidden h-[560px] lg:block"
          style={{ perspective: 1200 }}
        >
          <motion.div
            style={{ rotateX: rotX, rotateY: rotY, transformStyle: "preserve-3d" }}
            className="relative h-full w-full"
          >
            {/* Card 1 · main temple */}
            <div
              className="absolute right-0 top-8 h-72 w-64 overflow-hidden rounded-2xl border border-champagne/20 shadow-luxe-lg"
              style={{ transform: "translateZ(80px)" }}
            >
              <Image
                src="/rooms/gvd-suite-main.jpg"
                alt="GVD Suite at Guruvayur Dham"
                fill
                sizes="256px"
                className="object-cover photo-cinematic"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-ink/80 to-transparent" />
              <div className="absolute bottom-3 left-3 right-3">
                <p className="text-[10px] uppercase tracking-[0.2em] text-champagne">Signature</p>
                <p className="font-serif text-base text-ivory">GVD Suite</p>
              </div>
            </div>

            {/* Card 2 · room */}
            <div
              className="absolute left-0 top-32 h-64 w-56 overflow-hidden rounded-2xl border border-champagne/20 shadow-luxe-lg"
              style={{ transform: "translateZ(40px)" }}
            >
              <Image
                src="/rooms/deluxe-room-main.jpg"
                alt="Deluxe Room at Guruvayur Dham"
                fill
                sizes="224px"
                className="object-cover photo-cinematic"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-ink/80 to-transparent" />
              <div className="absolute bottom-3 left-3 right-3">
                <p className="text-[10px] uppercase tracking-[0.2em] text-champagne">From ₹1,250</p>
                <p className="font-serif text-base text-ivory">15+ Premium Rooms</p>
              </div>
            </div>

            {/* Card 3 · pooja */}
            <div
              className="absolute bottom-0 right-12 h-48 w-48 overflow-hidden rounded-2xl border border-champagne/20 shadow-luxe-lg"
              style={{ transform: "translateZ(120px)" }}
            >
              <Image
                src="/rooms/superior-room-main.jpg"
                alt="Superior Room at Guruvayur Dham"
                fill
                sizes="192px"
                className="object-cover photo-cinematic"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-ink/80 to-transparent" />
              <div className="absolute bottom-3 left-3 right-3">
                <p className="text-[10px] uppercase tracking-[0.2em] text-champagne">Family Choice</p>
                <p className="font-serif text-base text-ivory">Superior Room</p>
              </div>
            </div>

            {/* Floating star stat */}
            <div
              className="absolute left-8 top-0 rounded-2xl border border-champagne/20 bg-ink-card/80 p-4 backdrop-blur-md shadow-luxe-lg"
              style={{ transform: "translateZ(160px)" }}
            >
              <div className="flex items-center gap-1">
                {[0,1,2,3,4].map(i => <Star key={i} className="h-3 w-3 fill-gold text-gold" />)}
              </div>
              <p className="mt-1 font-serif text-2xl text-gold-foil">4.8</p>
              <p className="text-[10px] text-ivory/60">Google Rating</p>
            </div>
          </motion.div>
        </motion.div>
      </div>

      {/* Scroll indicator */}
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ delay: 1.5 }}
        className="absolute bottom-24 left-1/2 z-10 hidden -translate-x-1/2 flex-col items-center gap-2 text-ivory/50 lg:flex"
      >
        <span className="text-[10px] uppercase tracking-[0.3em]">Scroll</span>
        <div className="flex h-9 w-5 items-start justify-center rounded-full border border-champagne/30 p-1">
          <motion.span
            animate={{ y: [0, 10, 0] }}
            transition={{ duration: 1.6, repeat: Infinity }}
            className="h-1.5 w-1 rounded-full bg-champagne"
          />
        </div>
      </motion.div>
    </section>
  );
}

/* ============ MARQUEE STRIP ============ */
function MarqueeStrip() {
  return (
    <Marquee
      items={[
        "Mangala Aarti",
        "Abhishek",
        "Rajbhog Aarti",
        "Sandhya Aarti",
        "4.8 ★ Google Rating",
        "24×7 Hot Water",
        "Free Parking",
        "Pooja Booking",
        "15+ AC Rooms",
        "Since 2020",
      ]}
    />
  );
}

/* ============ WHY CHOOSE US ============ */
function WhyChooseUs() {
  const { t } = useI18n();
  const { navigate } = useHashRoute();
  const { get } = useContent();

  // Homepage stats - CMS-editable via:
  //   homepage.stats.rooms  (e.g. "15")
  //   homepage.stats.years (e.g. "10")
  //   homepage.stats.guests (e.g. "15000")
  //   homepage.stats.rating (e.g. "4.8")
  // Hardcoded fallbacks below match the values the user specified.
  const stats = [
    {
      value: Number(get("homepage.stats.rooms", "15")),
      suffix: "+",
      label: "AC rooms",
      decimals: 0,
    },
    {
      value: Number(get("homepage.stats.years", "5")),
      suffix: "+",
      label: "years of service",
      decimals: 0,
    },
    {
      value: Number(get("homepage.stats.guests", "10000")),
      suffix: "+",
      label: "happy guests",
      decimals: 0,
    },
    {
      value: Number(get("homepage.stats.rating", "4.8")),
      suffix: " ★",
      label: "Google rating",
      decimals: 1,
    },
  ];

  return (
    <section className="relative overflow-hidden bg-ink py-24 lg:py-32">
      <OmWatermark className="left-[-6rem] top-20" size="18rem" />
      <div className="container-x relative">
        <SectionHeader
          eyebrow={t("whyChooseUs.eyebrow")}
          title={<>More Than a Stay · A <GoldFoilText>Pilgrim Companion</GoldFoilText></>}
          subtitle="We've welcomed 10,000+ pilgrims since 2020. Every detail · from 24×7 hot water to free temple darshan guidance · is designed around what a pilgrim actually needs."
        />

        <div className="mt-14 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {WHY_CHOOSE_US.map((item, i) => {
            const Icon = getIcon(item.icon);
            return (
              <TiltCard key={i} maxTilt={6} className="h-full">
                <motion.div
                  initial={{ opacity: 0, y: 30 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true, margin: "-60px" }}
                  transition={{ duration: 0.5, delay: (i % 3) * 0.1 }}
                  className="card-luxe group h-full p-7"
                >
                  <span className="grid h-14 w-14 place-items-center rounded-2xl border border-champagne/20 bg-gradient-to-br from-champagne/15 to-transparent text-champagne transition-transform duration-300 group-hover:scale-110">
                    <Icon className="h-6 w-6" />
                  </span>
                  <h3 className="mt-5 font-serif text-xl text-ivory">{item.title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-ivory/60">{item.text}</p>
                </motion.div>
              </TiltCard>
            );
          })}
        </div>

        {/* Stats strip with count-up - values are CMS-editable */}
        <motion.div
          initial={{ opacity: 0, y: 30 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.6 }}
          className="mt-16 grid grid-cols-2 gap-4 rounded-3xl border border-champagne/15 bg-ink-card p-8 sm:grid-cols-4 lg:p-10"
        >
          {stats.map((s, i) => (
            <div key={i} className="text-center">
              <p className="font-serif text-4xl text-gold-foil sm:text-5xl">
                <CountUp to={s.value} suffix={s.suffix} decimals={s.decimals || 0} />
              </p>
              <p className="mt-1 text-xs uppercase tracking-[0.15em] text-ivory/60">{s.label}</p>
            </div>
          ))}
        </motion.div>
      </div>
    </section>
  );
}

/* ============ ROOM PREVIEWS ============ */
function RoomPreviews() {
  const { t } = useI18n();
  const { navigate } = useHashRoute();
  // Same pattern as PoojaPreview: fetch rooms from /api/rooms with hardcoded
  // ROOMS as fallback. Subscribe to onCMSInvalidate so admin edits to room
  // images / prices / descriptions reflect on the homepage without a refresh.
  const [cmsRooms, setCmsRooms] = useState<typeof ROOMS>([]);
  useEffect(() => {
    let active = true;
    const refetch = () => {
      fetchRooms()
        .then((data) => {
          if (!active) return;
          if (Array.isArray(data) && data.length > 0) {
            // RoomData has the same fields as ROOMS items plus extras (rates,
            // totalUnits, etc.) — the JSX only uses id/slug/name/price/image/
            // type/capacity/shortDesc/badge which all exist on both shapes.
            setCmsRooms(data as unknown as typeof ROOMS);
          }
        })
        .catch(() => {});
    };
    refetch();
    const unsub = onCMSInvalidate(refetch);
    return () => {
      active = false;
      unsub();
    };
  }, []);
  const featured = (cmsRooms.length > 0 ? cmsRooms : ROOMS).slice(0, 4);

  return (
    <section className="relative overflow-hidden bg-ink-soft py-24 lg:py-32">
      <div className="container-x">
        <div className="flex flex-col items-start justify-between gap-6 sm:flex-row sm:items-end">
          <SectionHeader
            align="left"
            eyebrow={t("rooms.eyebrow")}
            title={<>Cinematic Dark-Luxe <GoldFoilText>Rooms</GoldFoilText></>}
            subtitle="From ₹1,250/night King Deluxe to ₹2,699 Privilege Suite · every option is sanitised daily and a 2-minute walk from Mathura Junction railway station."
            className="!mx-0"
          />
          <MagneticButton variant="ghost" onClick={() => navigate("/rooms")}>
            View All Rooms <ArrowUpRight className="h-4 w-4" />
          </MagneticButton>
        </div>

        <div className="mt-12 grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
          {featured.map((room, i) => (
            <motion.div
              key={room.slug}
              initial={false}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true, margin: "-60px" }}
              transition={{ duration: 0.5, delay: i * 0.08 }}
            >
              <RoomPreviewCard room={room} onClick={() => navigate(`/rooms/${room.slug}`)} />
            </motion.div>
          ))}
        </div>
      </div>
    </section>
  );
}

function RoomPreviewCard({ room, onClick }: { room: typeof ROOMS[number]; onClick: () => void }) {
  return (
    <TiltCard maxTilt={6} className="h-full">
      <button
        onClick={onClick}
        className="card-luxe group block h-full w-full overflow-hidden text-left"
      >
        <div className="relative aspect-[4/5] overflow-hidden">
          <Image
            src={room.image}
            alt={`${room.name} at Guruvayur Dham`}
            fill
            sizes="(max-width: 768px) 100vw, (max-width: 1024px) 50vw, 25vw"
            className="object-cover photo-cinematic transition-transform duration-700 group-hover:scale-110"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-ink via-ink/30 to-transparent" />
          {room.badge && (
            <span className="absolute left-3 top-3 rounded-full border border-champagne/30 bg-ink/70 px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-champagne backdrop-blur-md">
              {room.badge}
            </span>
          )}
          <div className="absolute bottom-3 left-3 right-3">
            <p className="text-[10px] uppercase tracking-[0.2em] text-champagne/80">{room.type}</p>
            <p className="font-serif text-lg text-ivory">{room.name}</p>
            <div className="mt-1 flex items-center justify-between">
              <div className="flex items-center gap-1 text-xs">
                <Star className="h-3 w-3 fill-gold text-gold" />
                <span className="font-semibold text-ivory">{room.rating}</span>
                <span className="text-ivory/50">({room.reviews})</span>
              </div>
              <p className="font-serif text-base text-gold-foil">{formatINR(room.price)}</p>
            </div>
          </div>
        </div>
      </button>
    </TiltCard>
  );
}

/* ============ PLAN DARSHAN ============ */
function PlanDarshan() {
  const { t } = useI18n();
  const { navigate } = useHashRoute();
  const routes = ["/blog", "/pooja", "/events"];

  return (
    <section className="relative bg-ink py-24 lg:py-32">
      <div className="container-x">
        <SectionHeader
          eyebrow={t("darshan.eyebrow")}
          title={<>Everything You Need for a <GoldFoilText>Blessed Visit</GoldFoilText></>}
          subtitle="From darshan timings to festival calendars · we've put together the essential resources every Mathura pilgrim needs."
        />
        <div className="mt-12 grid gap-6 md:grid-cols-3">
          {DARSHAN_CARDS.map((card, i) => {
            const Icon = getIcon(card.icon);
            return (
              <TiltCard key={i} maxTilt={5}>
                <motion.button
                  initial={{ opacity: 0, y: 30 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true, margin: "-60px" }}
                  transition={{ duration: 0.5, delay: i * 0.1 }}
                  onClick={() => navigate(routes[i])}
                  className="card-luxe group relative h-full w-full overflow-hidden p-8 text-left"
                >
                  <div className="pointer-events-none absolute -right-8 -top-8 h-32 w-32 rounded-full bg-gradient-to-br from-champagne/10 to-transparent opacity-0 transition-opacity group-hover:opacity-100" />
                  <span className="grid h-16 w-16 place-items-center rounded-2xl border border-champagne/25 bg-gradient-to-br from-champagne/15 to-transparent text-champagne transition-transform duration-300 group-hover:scale-110">
                    <Icon className="h-7 w-7" />
                  </span>
                  <h3 className="mt-5 font-serif text-2xl text-ivory">{card.title}</h3>
                  <p className="mt-2 text-sm text-ivory/60">{card.text}</p>
                  <span className="mt-4 inline-flex items-center gap-1 text-sm font-semibold text-champagne">
                    {card.cta}
                    <ChevronRight className="h-4 w-4 transition-transform group-hover:translate-x-1" />
                  </span>
                </motion.button>
              </TiltCard>
            );
          })}
        </div>
      </div>
    </section>
  );
}

/* ============ PILGRIMAGE PLANNER - stunning feature card ============ */
const PLANNER_DAYS = [
  {
    day: 1,
    title: "Day 1 · Mathura",
    summary: "Krishna Janmabhoomi → Dwarkadhish → Vishram Ghat",
    stops: 3,
    icon: "🏛",
    highlight: "Mangala Aarti at 5 AM",
  },
  {
    day: 2,
    title: "Day 2 · Vrindavan",
    summary: "Banke Bihari → Prem Mandir → ISKCON",
    stops: 3,
    icon: "🪷",
    highlight: "Sandhya Aarti at 6 PM",
  },
  {
    day: 3,
    title: "Day 3 · Barsana",
    summary: "Radha Rani Mandir → Nandgaon → Return",
    stops: 2,
    icon: "🌸",
    highlight: "Sunset from Radha Kund",
  },
];

function PlannerCard() {
  const { navigate } = useHashRoute();
  const containerRef = useRef<HTMLDivElement>(null);
  const mx = useMotionValue(0);
  const my = useMotionValue(0);
  // 3D tilt - subtle, premium feel
  const rotX = useSpring(useTransform(my, [-0.5, 0.5], [4, -4]), { stiffness: 200, damping: 20 });
  const rotY = useSpring(useTransform(mx, [-0.5, 0.5], [-6, 6]), { stiffness: 200, damping: 20 });

  const onMove = (e: React.MouseEvent) => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    mx.set((e.clientX - rect.left) / rect.width - 0.5);
    my.set((e.clientY - rect.top) / rect.height - 0.5);
  };
  const onLeave = () => {
    mx.set(0);
    my.set(0);
  };

  const go = () => navigate("/planner");

  return (
    <section className="relative overflow-hidden bg-ink py-24 lg:py-32">
      {/* Ambient backdrop - mandala glow */}
      <div className="pointer-events-none absolute inset-0">
        <div className="absolute left-1/2 top-1/2 h-[40rem] w-[40rem] -translate-x-1/2 -translate-y-1/2 rounded-full bg-champagne/[0.06] blur-3xl" />
        <div className="absolute left-1/2 top-1/2 h-[28rem] w-[28rem] -translate-x-1/2 -translate-y-1/2 select-none font-serif text-[28rem] leading-none text-champagne/[0.03]">
          ☺
        </div>
      </div>

      <div className="container-x relative">
        <motion.div
          initial={{ opacity: 0, y: 30 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: "-80px" }}
          transition={{ duration: 0.6 }}
          className="mx-auto max-w-4xl text-center"
        >
          <span className="section-eyebrow">
            <Wand2 className="h-3.5 w-3.5" /> Free Interactive Tool
          </span>
          <h2 className="section-title mt-3">
            Plan Your <GoldFoilText>Sacred Journey</GoldFoilText> in 60 Seconds
          </h2>
          <p className="section-subtitle mt-3">
            Pick 1-3 days, choose which of the 7 Mathura temples to include, and we'll
            auto-build a day-by-day itinerary with darshan timings, travel time from
            Guruvayur Dham, and pro tips - all editable.
          </p>
        </motion.div>

        {/* The big card - clickable, tilt-enabled */}
        <motion.div
          ref={containerRef}
          onMouseMove={onMove}
          onMouseLeave={onLeave}
          onClick={go}
          initial={{ opacity: 0, y: 40 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: "-60px" }}
          transition={{ duration: 0.7 }}
          style={{ rotateX: rotX, rotateY: rotY, transformStyle: "preserve-3d" }}
          className="group relative mx-auto mt-12 max-w-5xl cursor-pointer overflow-hidden rounded-3xl border border-champagne/25 bg-gradient-to-br from-ink-card via-ink-card to-ink-soft p-8 shadow-luxe-lg sm:p-12"
        >
          {/* Hover glow */}
          <div className="pointer-events-none absolute inset-0 bg-gradient-to-tr from-champagne/0 via-champagne/0 to-champagne/0 transition-colors duration-500 group-hover:from-champagne/0 group-hover:via-champagne/[0.02] group-hover:to-champagne/[0.05]" />
          {/* Corner sparkles */}
          <div className="pointer-events-none absolute -right-12 -top-12 h-48 w-48 rounded-full bg-gradient-to-br from-champagne/15 to-transparent opacity-0 blur-2xl transition-opacity duration-500 group-hover:opacity-100" />
          <div className="pointer-events-none absolute -bottom-12 -left-12 h-48 w-48 rounded-full bg-gradient-to-tr from-champagne/10 to-transparent opacity-0 blur-2xl transition-opacity duration-500 group-hover:opacity-100" />

          {/* Header row */}
          <div className="relative flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="flex items-center gap-2">
                <span className="grid h-9 w-9 place-items-center rounded-full border border-champagne/25 bg-champagne/5 text-champagne">
                  <Route className="h-4 w-4" />
                </span>
                <h3 className="font-serif text-2xl text-ivory sm:text-3xl">
                  Pilgrimage <GoldFoilText>Planner</GoldFoilText>
                </h3>
              </div>
              <p className="mt-2 text-sm text-ivory/60">
                1-day · 2-day · 3-day itineraries · auto-optimized for darshan timings
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 self-start rounded-full border border-champagne/20 bg-champagne/5 px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-champagne sm:self-auto">
              <CheckCircle2 className="h-3 w-3" /> Free · No signup
            </span>
          </div>

          {/* 3-day preview cards */}
          <div className="relative mt-8 grid gap-4 sm:grid-cols-3" style={{ transform: "translateZ(40px)" }}>
            {PLANNER_DAYS.map((d, i) => (
              <motion.div
                key={d.day}
                initial={{ opacity: 0, y: 20 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true }}
                transition={{ duration: 0.4, delay: 0.15 + i * 0.1 }}
                className="relative overflow-hidden rounded-2xl border border-champagne/10 bg-ink/40 p-5 backdrop-blur-sm transition-all duration-300 hover:border-champagne/30 hover:bg-ink/60"
              >
                <div className="flex items-start justify-between">
                  <span className="font-serif text-3xl text-champagne/80">{d.icon}</span>
                  <span className="rounded-full border border-champagne/15 bg-champagne/5 px-2 py-0.5 text-[10px] font-semibold text-champagne/80">
                    Day {d.day}
                  </span>
                </div>
                <h4 className="mt-3 font-serif text-lg text-ivory">{d.title}</h4>
                <p className="mt-1 text-xs leading-relaxed text-ivory/55">{d.summary}</p>
                <div className="mt-3 flex items-center gap-3 text-[10px] text-ivory/40">
                  <span className="inline-flex items-center gap-1">
                    <MapPin className="h-3 w-3" /> {d.stops} stops
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3 w-3" /> {d.highlight}
                  </span>
                </div>
              </motion.div>
            ))}
          </div>

          {/* Feature bullets */}
          <div className="relative mt-6 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-[11px] text-ivory/50">
            {[
              "7 Mathura temples pre-loaded",
              "Auto darshan-timing aware",
              "Travel time from hotel included",
              "Save as PDF",
            ].map((f, i) => (
              <span key={i} className="inline-flex items-center gap-1.5">
                <CheckCircle2 className="h-3 w-3 text-champagne/60" /> {f}
              </span>
            ))}
          </div>

          {/* Big CTA */}
          <div className="relative mt-8 flex justify-center" style={{ transform: "translateZ(50px)" }}>
            <motion.button
              onClick={go}
              whileTap={{ scale: 0.98 }}
              className="btn-luxe inline-flex items-center gap-2 text-base sm:text-lg"
            >
              <CalendarDays className="h-5 w-5" /> Open Pilgrimage Planner
              <ChevronRight className="h-5 w-5 transition-transform group-hover:translate-x-1" />
            </motion.button>
          </div>
        </motion.div>

        {/* Sub-caption */}
        <p className="mt-5 text-center text-xs text-ivory/40">
          Click anywhere on the card to launch the planner in this tab.
        </p>
      </div>
    </section>
  );
}

/* ============ POOJA PREVIEW ============ */
function PoojaPreview() {
  const { t } = useI18n();
  const { navigate } = useHashRoute();
  // Fetch poojas from the CMS (with hardcoded POOJAS as fallback for cold
  // starts / DB outages / before useEffect completes). This is what makes
  // admin edits to pooja images reflect on the homepage — previously this
  // component used POOJAS.slice(0, 3) directly, completely ignoring the
  // CMS, so admin-saved image URLs never reached the homepage.
  const cmsPoojas = useCMSList<CMSPooja>("poojas", []);
  const featured = (cmsPoojas.length > 0 ? cmsPoojas : POOJAS).slice(0, 3);

  return (
    <section className="relative overflow-hidden bg-ink-soft py-24 lg:py-32">
      <OmWatermark className="right-[-6rem] top-32" size="20rem" />
      <div className="container-x relative">
        <div className="flex flex-col items-start justify-between gap-6 sm:flex-row sm:items-end">
          <SectionHeader
            align="left"
            eyebrow={t("pooja.eyebrow")}
            title={<>Book Sacred Poojas at <GoldFoilText>Temple Rates</GoldFoilText></>}
            subtitle="Zero commission, zero waiting in queue. Our team coordinates with the temple pandit on your behalf."
            className="!mx-0"
          />
          <MagneticButton variant="ghost" onClick={() => navigate("/pooja")}>
            View All Poojas <ArrowUpRight className="h-4 w-4" />
          </MagneticButton>
        </div>

        <div className="mt-12 grid gap-6 md:grid-cols-3">
          {featured.map((pooja, i) => (
            <motion.div
              key={pooja.id}
              initial={false}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true, margin: "-60px" }}
              transition={{ duration: 0.5, delay: i * 0.1 }}
              className="card-luxe group overflow-hidden"
            >
              <div className="relative aspect-[16/10] overflow-hidden">
                <Image
                  src={pooja.image}
                  alt={`${pooja.name} pooja at Shri Krishna Janmabhoomi`}
                  fill
                  sizes="(max-width: 768px) 100vw, 33vw"
                  className="object-cover photo-cinematic transition-transform duration-700 group-hover:scale-110"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-ink/80 to-transparent" />
                <span className="absolute bottom-3 right-3 rounded-full border border-champagne/30 bg-ink/70 px-3 py-1 text-xs font-bold text-gold-foil backdrop-blur-md">
                  {formatINR(pooja.price)}
                </span>
              </div>
              <div className="p-6">
                <h3 className="font-serif text-xl text-ivory">{pooja.name}</h3>
                <p className="mt-2 text-sm text-ivory/60 line-clamp-2">{pooja.description}</p>
                <a
                  href={waLink(`Namaskaram! I'd like to book the "${pooja.name}" pooja at Shri Krishna Janmabhoomi through Guruvayur Dham.`)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-4 inline-flex items-center gap-2 text-sm font-semibold text-champagne hover:text-champagne-bright"
                >
                  Book This Pooja <ChevronRight className="h-4 w-4" />
                </a>
              </div>
            </motion.div>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ============ TESTIMONIALS ============ */
function Testimonials() {
  const { t } = useI18n();
  const [idx, setIdx] = useState(0);
  const testimonial = TESTIMONIALS[idx];

  return (
    <section className="relative overflow-hidden bg-ink py-24 lg:py-32">
      <FloatingDiyas count={8} />
      <div className="container-x relative">
        <SectionHeader
          eyebrow={t("testimonials.eyebrow")}
          title={<>Loved by <GoldFoilText>10,000+ Pilgrims</GoldFoilText></>}
          subtitle={`${SITE.rating} ★ average rating across Google, Booking.com & MakeMyTrip from ${SITE.reviewCount}+ verified reviews.`}
        />

        <motion.div
          key={idx}
          initial={{ opacity: 0, y: 30 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6 }}
          className="mx-auto mt-12 max-w-3xl"
        >
          <div className="relative rounded-3xl border border-champagne/15 bg-ink-card p-8 backdrop-blur-md sm:p-12">
            <Quote className="h-12 w-12 text-champagne/40" fill="currentColor" />
            <p className="mt-4 font-serif text-xl leading-relaxed text-ivory sm:text-2xl">
              "{testimonial.text}"
            </p>
            <div className="mt-8 flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <span className="grid h-12 w-12 place-items-center rounded-full border border-champagne/25 bg-gradient-to-br from-champagne/15 to-transparent font-serif text-lg text-gold-foil">
                  {testimonial.name.charAt(0)}
                </span>
                <div>
                  <p className="font-semibold text-ivory">{testimonial.name}</p>
                  <p className="text-xs text-ivory/50">{testimonial.city}{testimonial.room && ` · ${testimonial.room}`}</p>
                </div>
              </div>
              <div className="flex gap-0.5">
                {Array.from({ length: 5 }).map((_, i) => (
                  <Star key={i} className={`h-4 w-4 ${i < testimonial.rating ? "fill-gold text-gold" : "fill-ivory/10 text-ivory/10"}`} />
                ))}
              </div>
            </div>
          </div>

          <div className="mt-6 flex items-center justify-center gap-2">
            {TESTIMONIALS.map((_, i) => (
              <button
                key={i}
                onClick={() => setIdx(i)}
                aria-label={`Testimonial ${i + 1}`}
                className={`h-2 rounded-full transition-all ${i === idx ? "w-8 bg-champagne" : "w-2 bg-ivory/20 hover:bg-ivory/40"}`}
              />
            ))}
          </div>
        </motion.div>
      </div>
    </section>
  );
}

/* ============ ABOUT TEASER ============ */
function AboutTeaser() {
  const { t } = useI18n();
  const { navigate } = useHashRoute();

  return (
    <section className="relative overflow-hidden bg-ink-soft py-24 lg:py-32">
      <div className="container-x">
        <div className="grid items-center gap-12 lg:grid-cols-2">
          {/* Image collage */}
          <div className="relative">
            <ImageReveal
              src="https://images.unsplash.com/photo-1582719478250-c89cae4dc85b?w=800&h=1000&fit=crop"
              alt="Guruvayur Dham reception"
              className="aspect-[4/5] rounded-3xl border border-champagne/15 shadow-luxe-lg"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.8 }}
              whileInView={{ opacity: 1, scale: 1 }}
              viewport={{ once: true }}
              transition={{ duration: 0.5, delay: 0.3 }}
              className="absolute -bottom-6 -right-4 rounded-2xl border border-champagne/20 bg-ink-card p-5 shadow-luxe-lg backdrop-blur-md sm:-right-6"
            >
              <p className="font-serif text-3xl text-gold-foil">5+</p>
              <p className="text-xs uppercase tracking-[0.15em] text-ivory/60">Years of Service</p>
            </motion.div>
          </div>

          {/* Text */}
          <div>
            <SectionHeader
              align="left"
              eyebrow={t("about.eyebrow")}
              title={<>A Modern Pilgrim Home Since <GoldFoilText>2020</GoldFoilText></>}
              className="!mx-0"
            />
            <p className="mt-5 text-base leading-relaxed text-ivory/70">
              Guruvayur Dham is an inviting haven of comfort and warm hospitality in Mathura.
              Since 2020, we've welcomed 10,000+ pilgrims with modern AC rooms, premium
              furnishings, and proximity to all major Braj temples. Owner Ram Meena and his team
              provide round-the-clock hospitality - from temple darshan guidance to local travel
              tips - making every pilgrim's Braj journey effortless and memorable.
            </p>
            <p className="mt-4 text-base leading-relaxed text-ivory/70">
              We are not a hotel · we are a pilgrim home. Every decision, from the 3 AM
              reception shift during Mangala Aarti darshan to the complimentary chai before temple
              visits, is made with the devotee in mind.
            </p>
            <div className="mt-7">
              <MagneticButton variant="ghost" onClick={() => navigate("/about")}>
                Read Our Story <ArrowUpRight className="h-4 w-4" />
              </MagneticButton>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ============ FINAL CTA ============ */
function FinalCTA() {
  const { t } = useI18n();
  const { navigate } = useHashRoute();
  return (
    <section className="relative overflow-hidden bg-ink py-24 lg:py-32">
      <FloatingDiyas count={12} />
      <OmWatermark className="left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2" size="24rem" />
      <div className="container-x relative">
        <motion.div
          initial={{ opacity: 0, y: 30 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.6 }}
          className="mx-auto max-w-3xl text-center"
        >
          <span className="section-eyebrow">
            <Sparkles className="h-3.5 w-3.5" /> Begin Your Journey
          </span>
          <h2 className="section-title mt-5">
            Your <GoldFoilText>Divine Comfort</GoldFoilText> Awaits
          </h2>
          <p className="section-subtitle mt-5">
            Book your luxury pilgrim stay today. Instant confirmation, zero booking
            fee, and the warmest welcome in Mathura.
          </p>
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <MagneticButton
              onClick={() => navigate("/book")}
            >
              Book Now <ChevronRight className="h-4 w-4" />
            </MagneticButton>
            <MagneticButton variant="ghost" href={`tel:${SITE.phoneRaw}`}>
              <Phone className="h-4 w-4" /> Call Us
            </MagneticButton>
          </div>
          <div className="mt-8 flex items-center justify-center gap-2 text-sm text-ivory/50">
            <MapPin className="h-4 w-4 text-champagne" />
            {SITE.shortAddress}
          </div>
        </motion.div>
      </div>
    </section>
  );
}
