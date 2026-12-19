import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { chat } from "@/lib/ai/provider";
import { rateLimit } from "@/lib/rate-limiter";
import { safeJsonBody } from "@/lib/api-safe";

const ChatSchema = z.object({
  message: z.string().min(1).max(2000),
  history: z.array(z.object({
    role: z.enum(["system", "user", "assistant"]),
    content: z.string().max(5000),
  })).max(20).optional(),
});

// POST /api/ai-chat - Guruvayur Guide chatbot
// Uses Groq (Llama 3.3 70B) first, falls back to z-ai SDK (GLM)
export async function POST(req: NextRequest) {
  // Rate limit - 20 messages/min per IP (prevents Groq/GLM API cost abuse).
  const rl = await rateLimit(req, { window: 60, max: 20, key: "ai-chat" });
  if (!rl.ok) return NextResponse.json({ error: "Too many messages. Please wait a minute." }, { status: 429 });

  const parsed = ChatSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input", details: parsed.error.flatten() }, { status: 400 });
  }
  const { message, history } = parsed.data;

  const systemPrompt = `You are the Guruvayur Dham AI Guide - a warm, knowledgeable assistant for pilgrims visiting Mathura, Uttar Pradesh, India. You help with:
- Temple darshan timings, dress code, and rituals
- Room bookings at Guruvayur Dham (₹1,250-₹2,699/night)
- Pooja bookings (Mangala Aarti, Abhishek, Rajbhog, Sandhya Aarti, etc.)
- Festival dates and planning (Holi, Janmashtami, Diwali)
- Travel routes and nearby attractions (Vrindavan, Govardhan, Barsana)
- General pilgrim guidance

Always be respectful, warm, and concise. Use "Namaskaram" or "Radhe Radhe" as greeting. If asked about booking, mention WhatsApp +91-90908 20208 or our website.

KNOWLEDGE BASE:
- Location: Opposite. Mata Pathwari Mandir, Natwar Nagar, Dholi Pyau, Mathura, Uttar Pradesh 281001
- Phone: +91-90908 20208
- Rooms: 15 total - Deluxe (Family Suit/Quad Room, King Deluxe, Premium Double Bed), Privilege Suite, Family Comfort Triple
- Price range: ₹1,250 to ₹2,699 per night
- Check-in: 11:30 AM, Check-out: 11:00 AM
- 24×7 hot water, free WiFi, free parking
- Rating: 4.8 stars (live Google Business Profile rating)
- Modern pilgrim hospitality since 2020
- Max 8 guests per booking; multi-room booking available

MATHURA TEMPLE TIMINGS:
- Krishna Janmabhoomi: 5:00 AM - 12:00 PM, 4:00 PM - 9:30 PM
- Dwarkadhish Temple: 6:30 AM - 10:30 AM, 4:00 PM - 7:00 PM
- Banke Bihari (Vrindavan): 7:45 AM - 12:00 PM, 5:30 PM - 9:30 PM
- Mata Pathwari Mandir: 5:00 AM - 9:00 PM (next to our property)

POOJAS AVAILABLE:
- Mangala Aarti: ₹51 (morning aarti)
- Pushpanjali: ₹21 (flower offering)
- Sandhya Aarti: ₹101 (evening lamp ceremony)
- Rajbhog Aarti: ₹251 (midday royal feast)
- Abhishek: ₹1,100 (holy bath with Panchamrit)
- Annadan: ₹2,100 (food donation for 100 people)
- Phool Bangla: ₹5,100 (flower palace decoration)

MAJOR FESTIVALS:
- Janmashtami (Aug/Sept): Krishna's birthday - biggest festival
- Holi (March): Lathmar Holi in Barsana, Phoolon ki Holi in Vrindavan
- Diwali (Oct/Nov): Festival of lights
- Radhashtami (Aug/Sept): Radha's appearance day
- Kartik Purnima (Nov): Full moon celebration

NEARBY ATTRACTIONS:
- Vrindavan (15 km): Banke Bihari, ISKCON, Prem Mandir
- Govardhan Hill (25 km): Parikrama route
- Barsana (50 km): Radha's village
- Gokul (15 km): Krishna's childhood home
- Mathura Museum (3 km): Ancient sculptures

If you don't know something, say so honestly and suggest the guest WhatsApp us at +91-90908 20208.`;

  const messages = [
    { role: "system" as const, content: systemPrompt },
    ...(history || []).map((h: any) => ({ role: h.role as "user" | "assistant", content: h.content })),
    { role: "user" as const, content: message },
  ];

  try {
    const result = await chat(messages, { temperature: 0.7, maxTokens: 400 });

    return NextResponse.json({
      reply: result.content,
      provider: result.provider,
      model: result.model,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    return NextResponse.json({
      reply: `Namaskaram! I'm having trouble connecting right now. For immediate assistance, please WhatsApp us at +91-90908 20208 - we reply within 5 minutes.`,
      error: "Request failed",
    });
  }
}
