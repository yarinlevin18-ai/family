import { createClient } from "@supabase/supabase-js";

// The publishable key is meant to be shipped to browsers; row-level security
// and the bucket policies (see supabase/migrations/0005_lockdown.sql) limit
// what it can do. The defaults point at the provisioned trip-album project so
// the deployed site keeps building; set NEXT_PUBLIC_SUPABASE_URL and
// NEXT_PUBLIC_SUPABASE_ANON_KEY (see .env.local.example) to use another one.
const DEFAULT_URL = "https://zgfkoyqlnshiivyzhumz.supabase.co";
const DEFAULT_KEY = "sb_publishable_iDSeFwvNBfzt2aUn6amSLg_pRyT6XL9";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL || DEFAULT_URL;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || DEFAULT_KEY;

export const supabase = createClient(url, anonKey);

export const PHOTOS_BUCKET = "photos";

/** Public URL prefix of files in this project's photos bucket. */
const STORAGE_PREFIX = `${url.replace(/\/+$/, "")}/storage/v1/object/public/${PHOTOS_BUCKET}/`;

/** True only for media stored in this project's own photos bucket. */
export function isOwnStorageUrl(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(STORAGE_PREFIX);
}
