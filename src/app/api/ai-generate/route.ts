import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { generateContent } from "@/lib/ai/provider";
import { requireStaff } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limiter";
import { safeJsonBody } from "@/lib/api-safe";

const GenerateSchema = z.object({
  // AUDIT FIX (R3): the enum didn't match the systemPrompts keys —
  // "blog-intro"/"room-desc"/"pooja-desc" silently fell back to the generic
  // prompt (three specialized prompts were dead), and the documented
  // "email"/"social"/"room-description" types were rejected with 400.
  // The enum now matches the prompt map exactly.
  type: z.enum(["seo-meta", "blog", "room-description", "pooja-description", "email", "social", "custom", "blog-intro", "room-desc", "pooja-desc"]),
  prompt: z.string().min(1).max(5000),
  context: z.string().max(5000).optional(),
});

// Legacy aliases → real systemPrompts keys.
const TYPE_ALIASES: Record<string, string> = {
  "blog-intro": "blog",
  "room-desc": "room-description",
  "pooja-desc": "pooja-description",
};

/**
 * POST /api/ai-generate
 * AI-powered content generation for blog posts, room descriptions, SEO meta, etc.
 * Uses Groq (Llama 3.3 70B) first, falls back to z-ai SDK (GLM)
 *
 * body: { type, prompt, context? }
 * type: "blog" | "room-description" | "seo-meta" | "pooja-description" | "email" | "social" | "custom"
 */
export async function POST(req: NextRequest) {
  // AI generation calls Groq / z-ai SDK (paid API). Require staff + rate-limit
  // to prevent cost-abuse via repeated automated calls.
  const { error } = await requireStaff(req);
  if (error) return error;
  const rl = await rateLimit(req, { window: 60, max: 10, key: "ai-generate" });
  if (!rl.ok) return NextResponse.json({ error: "Rate limit exceeded. Please wait before generating more content." }, { status: 429 });

  const parsed = GenerateSchema.safeParse(await safeJsonBody(req));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input", details: parsed.error.flatten() }, { status: 400 });
  }
  const { type, prompt, context } = parsed.data;

  if (!prompt) {
    return NextResponse.json({ error: "Prompt required" }, { status: 400 });
  }

  const systemPrompts: Record<string, string> = {
    blog: "You are a travel writer specializing in Indian pilgrimage destinations. Write engaging, SEO-optimized blog posts about Guruvayur Dham and Mathura. Use a warm, informative tone. Include practical tips for pilgrims. Always mention the address: Opposite Mata Pathwari Mandir, Natwar Nagar, Dholi Pyau, Mathura, UP 281001. Phone: +91-90908 20208.",
    "room-description": "You are a luxury hotel copywriter. Write compelling room descriptions that highlight comfort, cleanliness, and pilgrim-friendly features. Keep it 100-150 words. Mention amenities naturally.",
    "seo-meta": "You are an SEO expert. Generate optimized meta titles (under 60 chars) and meta descriptions (under 160 chars) for hotel web pages. Include relevant keywords naturally.",
    "pooja-description": "You are a knowledgeable temple priest. Write brief, respectful descriptions of Hindu poojas and offerings. Explain significance and what prasadam is included. Keep it 80-120 words.",
    email: "You are a warm hospitality email writer for Guruvayur Dham. Write professional but friendly emails for booking confirmations, festival greetings, and follow-ups. Always sign off as 'Guruvayur Dham Team'.",
    social: "You are a social media manager for a luxury pilgrim hotel. Write engaging Instagram/Facebook posts with relevant hashtags. Keep it under 200 characters + hashtags. Use emojis appropriately.",
    custom: "You are a helpful AI assistant for Guruvayur Dham, a luxury pilgrim hotel in Mathura, UP.",
  };

  const systemPromptKey = TYPE_ALIASES[type] || type;
  const systemPrompt = systemPrompts[systemPromptKey] || systemPrompts.custom;
  const fullPrompt = context ? `Context: ${context}\n\nRequest: ${prompt}` : prompt;

  try {
    const result = await generateContent(fullPrompt, systemPrompt, {
      temperature: 0.8,
      maxTokens: systemPromptKey === "seo-meta" ? 300 : 2000,
    });

    return NextResponse.json({
      content: result.content,
      provider: result.provider,
      type,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    return NextResponse.json({
      error: "Content generation failed",
      message: "Generation failed",
    }, { status: 500 });
  }
}

/**
 * GET /api/ai-generate - check AI provider status
 */
export async function GET() {
  const { isGroqAvailable, getGroqModels } = await import("@/lib/ai/provider");
  const groqAvailable = isGroqAvailable();
  let models: string[] = [];

  if (groqAvailable) {
    models = await getGroqModels();
  }

  return NextResponse.json({
    groq: {
      configured: groqAvailable,
      models: models.length > 0 ? models : ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"],
    },
    zai: {
      configured: true,
      model: "glm-4-flash",
    },
    primary: groqAvailable ? "groq" : "z-ai",
    fallback: "z-ai",
  });
}
