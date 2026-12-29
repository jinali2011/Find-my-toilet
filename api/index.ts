import express, { type Request, type Response } from "express";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { GoogleGenAI, Type } from "@google/genai";

interface RestroomRow {
  id: number;
  name: string;
  latitude: number;
  longitude: number;
  type: "public" | "commercial" | "paid";
  is_verified: boolean;
  is_accessible: boolean;
  has_baby_changing: boolean;
  is_gender_neutral: boolean;
  is_free: boolean;
  access_type: "open" | "customer" | "key";
  access_code: string | null;
  rating: number;
  review_count: number;
  created_at: string;
}

interface GeneratedRestroom {
  name: string;
  latitude: number;
  longitude: number;
  type: "public" | "commercial" | "paid";
  is_accessible: boolean;
  has_baby_changing: boolean;
  is_gender_neutral: boolean;
  is_free: boolean;
  access_type: "open" | "customer" | "key";
  description: string;
}

const VALID_TYPES = new Set(["public", "commercial", "paid"]);
const VALID_ACCESS_TYPES = new Set(["open", "customer", "key"]);
const VALID_ISSUE_TYPES = new Set(["dirty", "broken", "access", "closed"]);

let supabaseClient: SupabaseClient | null = null;

function cleanEnvValue(value?: string): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim() || undefined;
  }
  return trimmed || undefined;
}

function getSupabaseConfig(): { url?: string; key?: string; missing: string[] } {
  const url = cleanEnvValue(
    process.env.SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL
  );
  const key = cleanEnvValue(
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  );

  const missing: string[] = [];
  if (!url) missing.push("SUPABASE_URL");
  if (!key) missing.push("SUPABASE_PUBLISHABLE_KEY");
  return { url, key, missing };
}

function getSupabase(): { client: SupabaseClient | null; error?: string } {
  const { url, key, missing } = getSupabaseConfig();
  if (!url || !key) {
    return {
      client: null,
      error: `Missing server env var(s): ${missing.join(", ")}`,
    };
  }
  if (!supabaseClient) {
    try {
      supabaseClient = createClient(url, key, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid Supabase configuration";
      return {
        client: null,
        error: `Supabase config error: ${msg}`,
      };
    }
  }
  return { client: supabaseClient };
}

function toRestroomResponse(row: RestroomRow) {
  return {
    id: Number(row.id),
    name: row.name,
    latitude: row.latitude,
    longitude: row.longitude,
    type: row.type,
    is_verified: row.is_verified ? 1 : 0,
    is_accessible: row.is_accessible ? 1 : 0,
    has_baby_changing: row.has_baby_changing ? 1 : 0,
    is_gender_neutral: row.is_gender_neutral ? 1 : 0,
    is_free: row.is_free ? 1 : 0,
    access_type: row.access_type,
    access_code: row.access_code ?? undefined,
    rating: Number(row.rating),
    review_count: Number(row.review_count),
    created_at: row.created_at,
  };
}

function isValidCoordinate(lat: unknown, lng: unknown): lat is number {
  return (
    typeof lat === "number" &&
    typeof lng === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function parsePositiveId(raw: string): number | null {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    return null;
  }
  return id;
}

function isValidRating(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 5;
}

async function searchRestroomsInArea(lat: number, lng: number): Promise<GeneratedRestroom[]> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not set");
  }
  const ai = new GoogleGenAI({ apiKey });

  const response = await ai.models.generateContent({
    model: "gemini-3-flash-preview",
    contents: `Find real, publicly accessible restrooms, toilets, or washrooms near coordinates ${lat}, ${lng}.
    Include restrooms in cafes, malls, parks, and public buildings.
    Return a list of real places with their exact coordinates.`,
    config: {
      tools: [{ googleSearch: {} }],
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            name: { type: Type.STRING },
            latitude: { type: Type.NUMBER },
            longitude: { type: Type.NUMBER },
            type: { type: Type.STRING, enum: ["public", "commercial", "paid"] },
            is_accessible: { type: Type.BOOLEAN },
            has_baby_changing: { type: Type.BOOLEAN },
            is_gender_neutral: { type: Type.BOOLEAN },
            is_free: { type: Type.BOOLEAN },
            access_type: { type: Type.STRING, enum: ["open", "customer", "key"] },
            description: { type: Type.STRING },
          },
          required: [
            "name",
            "latitude",
            "longitude",
            "type",
            "is_accessible",
            "has_baby_changing",
            "is_gender_neutral",
            "is_free",
            "access_type",
          ],
        },
      },
    },
  });

  const text = response.text;
  if (!text) return [];
  return JSON.parse(text) as GeneratedRestroom[];
}

const app = express();
app.use(express.json());

app.get("/api/restrooms", async (_req: Request, res: Response) => {
  const { client: supabase, error: configError } = getSupabase();
  if (!supabase) {
    res.status(503).json({ error: configError });
    return;
  }

  const { data, error } = await supabase
    .from("restrooms")
    .select("*")
    .order("id", { ascending: true });

  if (error) {
    console.error("Error fetching restrooms:", error);
    res.status(500).json({ error: "Failed to load restrooms" });
    return;
  }

  res.json((data as RestroomRow[]).map(toRestroomResponse));
});

app.post("/api/restrooms", async (req: Request, res: Response) => {
  const { client: supabase, error: configError } = getSupabase();
  if (!supabase) {
    res.status(503).json({ error: configError });
    return;
  }

  const {
    name,
    latitude,
    longitude,
    type,
    is_accessible,
    has_baby_changing,
    is_gender_neutral,
    is_free,
    access_type,
    access_code,
  } = req.body ?? {};

  const trimmedName = typeof name === "string" ? name.trim() : "";
  if (!trimmedName) {
    res.status(400).json({ error: "Facility name is required" });
    return;
  }
  if (!isValidCoordinate(latitude, longitude)) {
    res.status(400).json({ error: "Valid latitude and longitude are required" });
    return;
  }
  const restroomType = typeof type === "string" && VALID_TYPES.has(type) ? type : "public";
  const accessType =
    typeof access_type === "string" && VALID_ACCESS_TYPES.has(access_type) ? access_type : "open";
  const normalizedCode =
    typeof access_code === "string" && access_code.trim().length > 0 ? access_code.trim() : null;

  const { data, error } = await supabase
    .from("restrooms")
    .insert({
      name: trimmedName,
      latitude,
      longitude,
      type: restroomType,
      is_accessible: Boolean(is_accessible),
      has_baby_changing: Boolean(has_baby_changing),
      is_gender_neutral: Boolean(is_gender_neutral),
      is_free: is_free === undefined ? true : Boolean(is_free),
      access_type: accessType,
      access_code: normalizedCode,
    })
    .select("id")
    .single();

  if (error) {
    console.error("Error adding restroom:", error);
    res.status(500).json({ error: "Failed to add restroom" });
    return;
  }

  res.status(201).json({ id: Number(data.id) });
});

app.post("/api/restrooms/search", async (req: Request, res: Response) => {
  const { latitude, longitude } = req.body ?? {};
  if (!isValidCoordinate(latitude, longitude)) {
    res.status(400).json({ error: "Valid latitude and longitude are required" });
    return;
  }
  if (!process.env.GEMINI_API_KEY) {
    res.status(503).json({ error: "GEMINI_API_KEY is not configured on the server" });
    return;
  }

  try {
    const results = await searchRestroomsInArea(latitude, longitude);
    res.json(results);
  } catch (error) {
    console.error("Error searching area:", error);
    res.status(500).json({ error: "Failed to search area" });
  }
});

app.post("/api/restrooms/:id/reviews", async (req: Request, res: Response) => {
  const { client: supabase, error: configError } = getSupabase();
  if (!supabase) {
    res.status(503).json({ error: configError });
    return;
  }

  const restroomId = parsePositiveId(req.params.id);
  if (!restroomId) {
    res.status(400).json({ error: "Invalid restroom id" });
    return;
  }

  const { rating, cleanliness, safety, ease_of_access, comment } = req.body ?? {};
  if (
    !isValidRating(rating) ||
    !isValidRating(cleanliness) ||
    !isValidRating(safety) ||
    !isValidRating(ease_of_access)
  ) {
    res.status(400).json({ error: "Ratings must be integers between 1 and 5" });
    return;
  }

  const { error } = await supabase.from("reviews").insert({
    restroom_id: restroomId,
    rating,
    cleanliness,
    safety,
    ease_of_access,
    comment: typeof comment === "string" && comment.trim().length > 0 ? comment.trim() : null,
  });

  if (error) {
    if (error.code === "23503") {
      res.status(404).json({ error: "Restroom not found" });
      return;
    }
    console.error("Error adding review:", error);
    res.status(500).json({ error: "Failed to add review" });
    return;
  }

  res.status(201).json({ success: true });
});

app.post("/api/restrooms/:id/reports", async (req: Request, res: Response) => {
  const { client: supabase, error: configError } = getSupabase();
  if (!supabase) {
    res.status(503).json({ error: configError });
    return;
  }

  const restroomId = parsePositiveId(req.params.id);
  if (!restroomId) {
    res.status(400).json({ error: "Invalid restroom id" });
    return;
  }

  const { issue_type, comment } = req.body ?? {};
  if (typeof issue_type !== "string" || !VALID_ISSUE_TYPES.has(issue_type)) {
    res.status(400).json({ error: "Invalid issue_type" });
    return;
  }

  const { error } = await supabase.from("reports").insert({
    restroom_id: restroomId,
    issue_type,
    comment: typeof comment === "string" && comment.trim().length > 0 ? comment.trim() : null,
  });

  if (error) {
    if (error.code === "23503") {
      res.status(404).json({ error: "Restroom not found" });
      return;
    }
    console.error("Error adding report:", error);
    res.status(500).json({ error: "Failed to submit report" });
    return;
  }

  res.status(201).json({ success: true });
});

app.use("/api/*", (_req: Request, res: Response) => {
  res.status(404).json({ error: "API endpoint not found" });
});

export default app;
