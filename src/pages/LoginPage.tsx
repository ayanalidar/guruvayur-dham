"use client";

import { useEffect, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  Settings, User as UserIcon, Mail, Phone, Lock, Eye, EyeOff, ChevronRight,
  ArrowLeft, KeyRound, ShieldCheck, Sparkles, Loader2, Check, Star,
  MapPin, Bell, MessageCircle,
} from "lucide-react";
import { useHashRoute } from "@/lib/router";
import { SITE, waLink } from "@/lib/site-data";
import { useContent } from "@/lib/use-cms";
import { GoldFoilText, MagneticButton } from "@/components/site/visuals";
import OAuthButtons from "@/components/site/OAuthButtons";
import LanguageSelector from "@/components/site/LanguageSelector";
import { useI18n } from "@/lib/i18n/context";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

type Tab = "staff" | "guest";
type StaffMode = "pin" | "email";
type GuestMode = "login" | "register" | "otp";

export default function LoginPage() {
  const { navigate } = useHashRoute();
  const { t } = useI18n();
  const { get } = useContent();
  // Login page images - editable via CMS content blocks
  const loginBgImage = get(
    "login.bgImage",
    "https://images.unsplash.com/photo-1542810634-71277d95dcbb?w=1200&h=1600&fit=crop"
  );
  const loginLogo = get("login.logo", "/logo-large.png");
  const brandName = get("site.name", "Guruvayur Dham");
  const brandTagline = get("footer.tagline", "Luxury Pilgrim Stay");
  const [tab, setTab] = useState<Tab>("guest");
  const [staffMode, setStaffMode] = useState<StaffMode>("pin");
  const [guestMode, setGuestMode] = useState<GuestMode>("login");
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  const [pin, setPin] = useState("");
  const [staffEmail, setStaffEmail] = useState("");
  const [staffPassword, setStaffPassword] = useState("");

  const [guestEmail, setGuestEmail] = useState("");
  const [guestPassword, setGuestPassword] = useState("");
  const [guestName, setGuestName] = useState("");
  const [guestPhone, setGuestPhone] = useState("");
  const [otpPhone, setOtpPhone] = useState("");
  const [otp, setOtp] = useState("");
  const [otpSent, setOtpSent] = useState(false);


  useEffect(() => {
    // Check for OAuth error in the URL query string (NextAuth redirects
    // back here with ?error=google / ?error=Configuration / etc. when
    // the OAuth flow fails). Show a toast so the user knows what happened.
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const oauthError = params.get("error");
      if (oauthError) {
        const errorMessages: Record<string, string> = {
          google: "Google sign-in failed. Check that the redirect URI is set to https://www.guruvayurdham.co.in/api/auth/callback/google in Google Cloud Console.",
          facebook: "Facebook sign-in failed. Check Facebook app configuration.",
          Configuration: "Auth configuration error. Make sure NEXTAUTH_SECRET + GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET are set as Vercel env vars.",
          OAuthSignin: "Could not start OAuth flow. Check GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET env vars.",
          OAuthCallback: "OAuth callback failed. Most likely the redirect URI doesn't match Google Cloud Console settings.",
          OAuthCreateAccount: "Could not create user account after Google sign-in.",
          AccessDenied: "Access denied. You may not have permission.",
        };
        toast.error(errorMessages[oauthError] || `Sign-in error: ${oauthError}`);
        // Clean the error from the URL so it doesn't show on refresh
        window.history.replaceState(null, "", window.location.pathname);
      }

      // Check if NextAuth returned an appSessionToken (from the OAuth
      // bridge in oauth.ts). If so, set the session cookie and redirect
      // to the dashboard.
      const sessionToken = params.get("sessionToken");
      if (sessionToken) {
        document.cookie = `session_token=${sessionToken}; path=/; max-age=${7 * 24 * 60 * 60}; samesite=lax${window.location.protocol === "https:" ? "; secure" : ""}`;
        window.history.replaceState(null, "", window.location.pathname);
        navigate("/dashboard");
        return;
      }
    }

    fetch("/api/auth/session", { cache: "no-store" })
      .then(r => r.json())
      .then(j => {
        if (j.authenticated) {
          if (j.role === "GUEST") navigate("/dashboard");
          else navigate("/admin/hub");
        } else if (j.appSessionToken) {
          // NextAuth session returned an app session token — set the cookie
          // so the app's own auth (getUserFromRequest) recognizes the user.
          document.cookie = `session_token=${j.appSessionToken}; path=/; max-age=${7 * 24 * 60 * 60}; samesite=lax${window.location.protocol === "https:" ? "; secure" : ""}`;
          navigate(j.role === "GUEST" ? "/dashboard" : "/admin/hub");
        }
      });
  }, [navigate]);

  const handleStaffLogin = async () => {
    setLoading(true);
    try {
      const body = staffMode === "pin"
        ? { type: "pin", pin }
        : { type: "staff", email: staffEmail, password: staffPassword };
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (j.error) toast.error(j.error);
      else { toast.success(`Welcome back, ${j.user.name}!`); navigate("/admin/hub"); }
    } catch { toast.error("Login failed"); }
    setLoading(false);
  };

  const handleGuestLogin = async () => {
    setLoading(true);
    try {
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "guest", email: guestEmail, password: guestPassword }),
      });
      const j = await r.json();
      if (j.error) toast.error(j.error);
      else { toast.success(`Welcome back, ${j.user.name}!`); navigate("/dashboard"); }
    } catch { toast.error("Login failed"); }
    setLoading(false);
  };

  const handleForgotPassword = async () => {
    if (!guestEmail) { toast.error("Enter your email first"); return; }
    setLoading(true);
    try {
      const r = await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: guestEmail }),
      });
      const j = await r.json();
      toast.success(j.message || "If the email exists, a reset link has been sent.");
    } catch { toast.error("Failed to send reset link"); }
    setLoading(false);
  };

  const handleGuestRegister = async () => {
    setLoading(true);
    try {
      const r = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: guestName, email: guestEmail, password: guestPassword, phone: guestPhone }),
      });
      const j = await r.json();
      if (j.error) toast.error(j.error);
      else { toast.success("Account created! Welcome to Guruvayur Dham."); navigate("/dashboard"); }
    } catch { toast.error("Registration failed"); }
    setLoading(false);
  };

  const sendOtp = async () => {
    if (!otpPhone || otpPhone.length < 10) { toast.error("Enter a valid phone number"); return; }
    setLoading(true);
    try {
      const r = await fetch("/api/auth/otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: otpPhone }),
      });
      const j = await r.json();
      if (j.error) toast.error(j.error);
      else {
        setOtpSent(true);
        toast.success(j.message || `OTP sent to ${otpPhone}`);
        // Dev/demo: the API returns the OTP inline (never in production) —
        // surface it so the flow is testable without WhatsApp configured.
        if (j.otp) toast.info(`Dev OTP: ${j.otp}`, { duration: 15000 });
      }
    } catch { toast.error("Failed to send OTP"); }
    setLoading(false);
  };

  const verifyOtp = async () => {
    setLoading(true);
    try {
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "otp", phone: otpPhone, otp }),
      });
      const j = await r.json();
      if (j.error) toast.error(j.error);
      else { toast.success(`Welcome!`); navigate("/dashboard"); }
    } catch { toast.error("OTP verification failed"); }
    setLoading(false);
  };

  return (
    <div className="min-h-screen bg-ink lg:grid lg:grid-cols-2 lg:pt-0">
      {/* ===== LEFT: Brand visual (desktop only) ===== */}
      <div className="relative hidden overflow-hidden lg:block">
        {/* Dark gradient background */}
        <div className="absolute inset-0 bg-gradient-to-br from-ink via-ink-soft to-ink" />
        {/* Subtle radial glow behind logo */}
        <div className="pointer-events-none absolute left-1/2 top-1/2 h-96 w-96 -translate-x-1/2 -translate-y-1/2 rounded-full bg-champagne/8 blur-3xl" />

        {/* Content */}
        <div className="relative flex h-full flex-col justify-between p-12">
          {/* Top: small logo + brand name */}
          <div className="flex items-center gap-3">
            <img
              src={loginLogo}
              alt={brandName}
              className="h-12 w-12 object-contain"
              style={{ filter: "drop-shadow(0 0 8px rgba(212,175,55,0.3))" }}
            />
            <div>
              <p className="font-serif text-xl font-medium text-ivory">{brandName}</p>
              <p className="text-[10px] uppercase tracking-[0.3em] text-champagne/70">{brandTagline}</p>
            </div>
          </div>

          {/* Center: large logo */}
          <div className="flex flex-col items-center justify-center">
            <motion.div
              initial={{ opacity: 0, scale: 0.7 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.8, ease: "easeOut" }}
            >
              <img
                src="/guruyavur.png"
                alt={brandName}
                className="h-64 w-64 object-contain"
                style={{ filter: "drop-shadow(0 0 24px rgba(212,175,55,0.25))" }}
                draggable={false}
              />
            </motion.div>
            <motion.h1
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.7, delay: 0.3 }}
              className="mt-6 font-serif text-4xl leading-tight text-ivory text-center"
            >
              Begin Your<br />
              <span className="text-gold-foil">Sacred Journey</span>
            </motion.h1>
            <motion.p
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.6, delay: 0.5 }}
              className="mt-4 text-center text-sm leading-relaxed text-ivory/60 max-w-sm"
            >
              Book luxury rooms, manage your pooja bookings, track loyalty points, and access exclusive features. All in one place.
            </motion.p>

            {/* Features */}
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.6, delay: 0.7 }}
              className="mt-8 space-y-3"
            >
              {[
                { icon: Star, text: "Instant booking with live availability" },
                { icon: Bell, text: "Festival alerts & darshan reminders" },
                { icon: ShieldCheck, text: "Secure payments via Razorpay" },
                { icon: MapPin, text: SITE.shortAddress },
              ].map((f, i) => (
                <div key={i} className="flex items-center gap-3 text-sm text-ivory/80">
                  <span className="grid h-8 w-8 flex-shrink-0 place-items-center rounded-full border border-champagne/20 bg-ink/50 backdrop-blur-sm">
                    <f.icon className="h-4 w-4 text-champagne" />
                  </span>
                  {f.text}
                </div>
              ))}
            </motion.div>
          </div>

          {/* Bottom: rating + contact */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="flex">
                {[0,1,2,3,4].map(i => <Star key={i} className="h-4 w-4 fill-gold text-gold" />)}
              </div>
              <span className="text-sm text-ivory/60">{SITE.rating} · {SITE.reviewCount}+ reviews</span>
            </div>
            <a href={`tel:${SITE.phoneRaw}`} className="text-sm text-champagne hover:text-champagne-bright">
              {SITE.phone}
            </a>
          </div>
        </div>
      </div>

      {/* ===== RIGHT: Login form ===== */}
      <div className="relative flex min-h-screen items-center justify-center px-4 pb-12 pt-8 sm:pt-12 lg:min-h-screen lg:pt-0">
        {/* Language selector - top-right of right panel */}
        <div className="absolute right-4 top-4 z-10 sm:right-6 sm:top-6">
          <LanguageSelector />
        </div>
        <div className="w-full max-w-md">
          {/* Mobile logo + features */}
          <div className="mb-8 flex flex-col items-center gap-4 lg:hidden">
            <img
              src="/guruyavur.png"
              alt={brandName}
              className="h-24 w-24 object-contain"
              style={{ filter: "drop-shadow(0 0 12px rgba(212,175,55,0.2))" }}
              draggable={false}
            />
            <div className="flex items-center gap-2">
              <div className="flex">
                {[0,1,2,3,4].map(i => <Star key={i} className="h-3.5 w-3.5 fill-gold text-gold" />)}
              </div>
              <span className="text-xs text-ivory/60">{SITE.rating} · {SITE.reviewCount}+ reviews</span>
            </div>
            {/* Mobile features */}
            <div className="grid w-full grid-cols-2 gap-2">
              {[
                { icon: Star, text: "Instant booking" },
                { icon: Bell, text: "Festival alerts" },
                { icon: ShieldCheck, text: "Secure payments" },
                { icon: MapPin, text: SITE.shortAddress.substring(0, 30) + "..." },
              ].map((f, i) => (
                <div key={i} className="flex items-center gap-1.5 rounded-lg border border-champagne/10 bg-ink/50 px-2 py-1.5 text-[10px] text-ivory/70">
                  <f.icon className="h-3 w-3 flex-shrink-0 text-champagne" />
                  <span className="truncate">{f.text}</span>
                </div>
              ))}
            </div>
          </div>

          {/* Tab switcher */}
          <div className="mb-8 flex gap-1.5 rounded-full border border-champagne/15 bg-ink-card p-1.5">
            <button
              onClick={() => setTab("guest")}
              className={cn(
                "flex flex-1 items-center justify-center gap-2 rounded-full px-4 py-2.5 text-sm font-semibold transition-all",
                tab === "guest" ? "bg-champagne text-ink" : "text-ivory/60 hover:text-ivory"
              )}
            >
              <UserIcon className="h-4 w-4" /> {t("login.guest")}
            </button>
            <button
              onClick={() => setTab("staff")}
              className={cn(
                "flex flex-1 items-center justify-center gap-2 rounded-full px-4 py-2.5 text-sm font-semibold transition-all",
                tab === "staff" ? "bg-champagne text-ink" : "text-ivory/60 hover:text-ivory"
              )}
            >
              <Settings className="h-4 w-4" /> {t("login.staff")}
            </button>
          </div>

          {/* Form card */}
          <div className="card-luxe p-6 sm:p-8">
            <AnimatePresence mode="wait">
              {/* ===== GUEST ===== */}
              {tab === "guest" && (
                <motion.div key="guest" initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -20 }}>
                  <div className="mb-6 flex gap-1 border-b border-champagne/10">
                    {[
                      { key: "login", label: "Login" },
                      { key: "register", label: "Register" },
                      { key: "otp", label: "OTP" },
                    ].map((t) => (
                      <button
                        key={t.key}
                        onClick={() => setGuestMode(t.key as GuestMode)}
                        className={cn(
                          "px-4 py-2 text-sm font-semibold transition-all",
                          guestMode === t.key ? "border-b-2 border-champagne text-champagne" : "text-ivory/50 hover:text-ivory"
                        )}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>

                  {/* Guest Login */}
                  {guestMode === "login" && (
                    <div className="space-y-4">
                      <Field icon={Mail} label="Email">
                        <input type="email" value={guestEmail} onChange={(e) => setGuestEmail(e.target.value)} placeholder="rajesh@example.com" className="input-luxe" />
                      </Field>
                      <Field icon={Lock} label="Password">
                        <div className="relative">
                          <input type={showPassword ? "text" : "password"} value={guestPassword} onChange={(e) => setGuestPassword(e.target.value)} placeholder="••••••••" className="input-luxe pr-10" />
                          <button onClick={() => setShowPassword(!showPassword)} className="absolute right-3 top-1/2 -translate-y-1/2 text-ivory/40">
                            {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                          </button>
                        </div>
                      </Field>
                      <button onClick={handleGuestLogin} disabled={loading} className="btn-luxe w-full">
                        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <>{t("login.signIn")} <ChevronRight className="h-4 w-4" /></>}
                      </button>
                      <button onClick={handleForgotPassword} className="block w-full text-center text-xs text-champagne hover:text-champagne-bright">
                        {t('login.forgotPassword')}
                      </button>
                    </div>
                  )}

                  {/* Guest Register */}
                  {guestMode === "register" && (
                    <div className="space-y-4">
                      <Field icon={UserIcon} label="Full Name">
                        <input value={guestName} onChange={(e) => setGuestName(e.target.value)} placeholder="Rajesh Sharma" className="input-luxe" />
                      </Field>
                      <Field icon={Mail} label="Email">
                        <input type="email" value={guestEmail} onChange={(e) => setGuestEmail(e.target.value)} placeholder="rajesh@example.com" className="input-luxe" />
                      </Field>
                      <Field icon={Phone} label="Phone (optional)">
                        <input value={guestPhone} onChange={(e) => setGuestPhone(e.target.value)} placeholder="+91 98765 43210" className="input-luxe" />
                      </Field>
                      <Field icon={Lock} label="Password (min 8 chars, letters + numbers)">
                        <div className="relative">
                          <input type={showPassword ? "text" : "password"} value={guestPassword} onChange={(e) => setGuestPassword(e.target.value)} placeholder="••••••••" className="input-luxe pr-10" />
                          <button onClick={() => setShowPassword(!showPassword)} className="absolute right-3 top-1/2 -translate-y-1/2 text-ivory/40">
                            {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                          </button>
                        </div>
                      </Field>
                      <button onClick={handleGuestRegister} disabled={loading} className="btn-luxe w-full">
                        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <>{t("login.createAccount")} <ChevronRight className="h-4 w-4" /></>}
                      </button>
                    </div>
                  )}

                  {/* Guest OTP */}
                  {guestMode === "otp" && (
                    <div className="space-y-4">
                      {!otpSent ? (
                        <>
                          <Field icon={Phone} label="Phone Number">
                            <input value={otpPhone} onChange={(e) => setOtpPhone(e.target.value)} placeholder="+91 98765 43210" className="input-luxe" />
                          </Field>
                          <button onClick={sendOtp} disabled={loading} className="btn-luxe w-full">
                            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <>{t("login.sendOtp")} <ChevronRight className="h-4 w-4" /></>}
                          </button>
                        </>
                      ) : (
                        <>
                          <div className="rounded-lg border border-champagne/15 bg-ink/50 p-3 text-sm text-ivory/70">
                            OTP sent to <strong className="text-champagne">{otpPhone}</strong>
                          </div>
                          <Field icon={KeyRound} label="Enter 6-digit OTP">
                            <input value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))} maxLength={6} placeholder="123456" className="input-luxe text-center text-2xl tracking-[0.5em]" />
                          </Field>
                          <button onClick={verifyOtp} disabled={loading || otp.length !== 6} className="btn-luxe w-full">
                            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <>{t("login.verifySignIn")} <Check className="h-4 w-4" /></>}
                          </button>
                          <button onClick={() => { setOtpSent(false); setOtp(""); }} className="w-full text-center text-xs text-ivory/50 hover:text-champagne">
                            Change phone number
                          </button>
                        </>
                      )}
                    </div>
                  )}

                  {/* OAuth */}
                  {(guestMode === "login" || guestMode === "register") && <OAuthButtons />}
                </motion.div>
              )}

              {/* ===== STAFF ===== */}
              {tab === "staff" && (
                <motion.div key="staff" initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -20 }}>
                  <div className="mb-6 flex gap-1 border-b border-champagne/10">
                    {[
                      { key: "pin", label: "PIN Login" },
                      { key: "email", label: "Email + Password" },
                    ].map((t) => (
                      <button
                        key={t.key}
                        onClick={() => setStaffMode(t.key as StaffMode)}
                        className={cn(
                          "px-4 py-2 text-sm font-semibold transition-all",
                          staffMode === t.key ? "border-b-2 border-champagne text-champagne" : "text-ivory/50 hover:text-ivory"
                        )}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>

                  {staffMode === "pin" && (
                    <div className="space-y-4">
                      <div className="rounded-lg border border-champagne/15 bg-ink/50 p-3 text-xs text-ivory/60">
                        <ShieldCheck className="mr-1 inline h-3.5 w-3.5 text-champagne" />
                        Quick login for staff. Enter your 4-digit PIN.
                      </div>
                      <Field icon={KeyRound} label="Staff PIN">
                        <input value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 4))} maxLength={4} placeholder="••••" className="input-luxe text-center text-2xl tracking-[0.5em]" />
                      </Field>
                      <button onClick={handleStaffLogin} disabled={loading || pin.length !== 4} className="btn-luxe w-full">
                        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <>{t("login.signIn")} <ChevronRight className="h-4 w-4" /></>}
                      </button>
                      <div className="rounded-lg border border-champagne/10 bg-ink/30 p-3 text-xs text-ivory/50">
                      </div>
                    </div>
                  )}

                  {staffMode === "email" && (
                    <div className="space-y-4">
                      <Field icon={Mail} label="Staff Email">
                        <input type="email" value={staffEmail} onChange={(e) => setStaffEmail(e.target.value)} placeholder="manager@guruvayurdham.co.in" className="input-luxe" />
                      </Field>
                      <Field icon={Lock} label="Password">
                        <div className="relative">
                          <input type={showPassword ? "text" : "password"} value={staffPassword} onChange={(e) => setStaffPassword(e.target.value)} placeholder="••••••••" className="input-luxe pr-10" />
                          <button onClick={() => setShowPassword(!showPassword)} className="absolute right-3 top-1/2 -translate-y-1/2 text-ivory/40">
                            {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                          </button>
                        </div>
                      </Field>
                      <button onClick={handleStaffLogin} disabled={loading} className="btn-luxe w-full">
                        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <>{t("login.signIn")} <ChevronRight className="h-4 w-4" /></>}
                      </button>
                    </div>
                  )}
                </motion.div>
              )}
            </AnimatePresence>

            {/* Footer */}
            <div className="mt-6 flex items-center justify-between text-xs">
              <button onClick={() => navigate("/")} className="text-ivory/50 hover:text-champagne">
                <ArrowLeft className="mr-1 inline h-3 w-3" /> {t('login.backHome')}
              </button>
              <span className="text-ivory/40">{t('login.secure')}</span>
            </div>
          </div>

          {/* Trust badges */}
          <div className="mt-6 flex items-center justify-center gap-4 text-xs text-ivory/40">
            <span className="inline-flex items-center gap-1"><Lock className="h-3 w-3" /> Encrypted</span>
            <span className="inline-flex items-center gap-1"><ShieldCheck className="h-3 w-3" /> Secure</span>
            <span className="inline-flex items-center gap-1"><Sparkles className="h-3 w-3" /> Fast</span>
          </div>

          {/* GuardianX credit */}
          <p className="mt-6 text-center text-[10px] text-ivory/30">
            Made And Maintained By:{" "}
            <a
              href="#"
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold text-champagne/50 transition-colors hover:text-champagne"
            >
              GuardianX
            </a>
          </p>
        </div>
      </div>

      <style jsx>{`
        :global(.input-luxe) {
          width: 100%;
          border-radius: 0.75rem;
          border: 1px solid rgba(212, 196, 168, 0.15);
          background: rgba(15, 10, 8, 0.5);
          padding: 0.625rem 0.875rem;
          font-size: 0.875rem;
          color: #F5EFE6;
          outline: none;
          transition: border-color 0.2s;
        }
        :global(.input-luxe::placeholder) { color: rgba(168, 155, 140, 0.5); }
        :global(.input-luxe:focus) { border-color: rgba(212, 196, 168, 0.4); }
      `}</style>
    </div>
  );
}

function Field({ icon: Icon, label, children }: any) {
  return (
    <div>
      <label className="mb-1.5 flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-ivory/50">
        <Icon className="h-3 w-3" /> {label}
      </label>
      {children}
    </div>
  );
}
