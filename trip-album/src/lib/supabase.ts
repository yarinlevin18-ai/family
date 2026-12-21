import { createClient } from "@supabase/supabase-js";

// Set both in .env.local (see .env.local.example) and in the Vercel project.
// The publishable key is meant to be shipped to browsers; row-level security
// and the bucket policies limit what it can do.
const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

if (!url || !anonKey) {
  throw new Error(
    "Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_ANON_KEY. " +
      "Copy .env.local.example to .env.local (or set them in Vercel) and restart."
  );
}

export const supabase = createClient(url, anonKey);

export const PHOTOS_BUCKET = "photos";

/** Public URL prefix of files in this project's photos bucket. */
const STORAGE_PREFIX = `${url.replace(/\/+$/, "")}/storage/v1/object/public/${PHOTOS_BUCKET}/`;

/** True only for media stored in this project's own photos bucket. */
export function isOwnStorageUrl(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(STORAGE_PREFIX);
}
