import { supabase, PHOTOS_BUCKET, isOwnStorageUrl } from "./supabase";
import { PHOTO_COLUMNS, type Photo } from "./types";
import { mediaTypeOf, safeFileName } from "./format";
import { perceptualHash } from "./hash";
import type { FileMeta } from "./groups";

export async function fetchPhotos(): Promise<Photo[]> {
  const { data, error } = await supabase
    .from("photos")
    .select(PHOTO_COLUMNS)
    .order("created_at", { ascending: false });
  if (error) throw new Error(error.message);
  // Only show media that lives in this project's own storage bucket.
  return ((data ?? []) as Photo[]).filter((p) => isOwnStorageUrl(p.url));
}

export async function setFavorite(id: string, value: boolean) {
  const { error } = await supabase
    .from("photos")
    .update({ is_favorite: value })
    .eq("id", id);
  if (error) throw new Error(error.message);
}

/**
 * Supabase storage rejects anything larger than this. Files are uploaded exactly
 * as they came off the camera, so we never shrink one to fit: we say so instead.
 */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export class TooLargeError extends Error {
  constructor() {
    super("הקובץ גדול מ‑50MB, מעבר למה שהאחסון מאפשר");
    this.name = "TooLargeError";
  }
}

export class NetworkError extends Error {
  constructor(message = "החיבור לאינטרנט נותק") {
    super(message);
    this.name = "NetworkError";
  }
}

/** supabase-js surfaces browser network failures as a generic "Failed to fetch". */
function isNetworkFailure(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  return /failed to fetch|networkerror|load failed|network request failed|fetch failed/i.test(msg);
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Resolve once the browser reports it is online again (or immediately). */
function waitForOnline(timeoutMs = 60_000) {
  if (typeof navigator === "undefined" || navigator.onLine) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      window.removeEventListener("online", done);
      resolve();
    };
    window.addEventListener("online", done);
    setTimeout(done, timeoutMs);
  });
}

/** Retry a step on network failures with backoff; other errors are thrown immediately. */
async function withRetry<T>(step: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 0; i < attempts; i++) {
    try {
      await waitForOnline();
      return await step();
    } catch (e) {
      if (!isNetworkFailure(e)) throw e;
      await sleep(Math.min(1000 * 2 ** i, 15_000));
    }
  }
  throw new NetworkError();
}

export async function uploadPhoto(
  file: File,
  uploaderName: string,
  caption: string
): Promise<Photo> {
  if (file.size > MAX_UPLOAD_BYTES) throw new TooLargeError();

  const path = `${Date.now()}-${crypto.randomUUID()}-${safeFileName(file.name)}`;
  const type = mediaTypeOf(file);
  // Hashing reads a scaled copy in memory; `file` itself is uploaded untouched.
  const phash = type === "image" ? await perceptualHash(file) : null;

  await withRetry(async () => {
    const { error } = await supabase.storage
      .from(PHOTOS_BUCKET)
      .upload(path, file, { contentType: file.type, upsert: true });
    if (error) throw new Error(error.message);
  });

  const {
    data: { publicUrl },
  } = supabase.storage.from(PHOTOS_BUCKET).getPublicUrl(path);

  return withRetry(async () => {
    // add_photo() checks the file really is in the bucket and hands back a
    // secret delete token, kept only on this device.
    const { data, error } = await supabase.rpc("add_photo", {
      p_uploader_name: uploaderName,
      p_url: publicUrl,
      p_caption: caption.trim() || null,
      p_media_type: type,
      p_phash: phash,
    });
    if (error) throw new Error(error.message);
    const { delete_token, ...photo } = data as Photo & { delete_token: string };
    saveDeleteToken(photo.id, delete_token);
    return photo as Photo;
  });
}

/** Sizes and checksums of the stored files, for exact-duplicate detection. */
export async function fetchFileMeta(): Promise<Map<string, FileMeta>> {
  const { data, error } = await supabase.from("photo_files").select("id, bytes, etag");
  if (error) throw new Error(error.message);
  return new Map(
    (data ?? []).map((r) => [r.id as string, { bytes: r.bytes as number | null, etag: r.etag as string | null }])
  );
}

export async function savePhash(id: string, phash: string) {
  const { error } = await supabase.from("photos").update({ phash }).eq("id", id);
  if (error) throw new Error(error.message);
}

/** Mark one photo as the keeper of its group; the others in `groupIds` lose the mark. */
export async function setPick(pickId: string, groupIds: string[]) {
  const others = groupIds.filter((id) => id !== pickId);
  if (others.length) {
    const { error } = await supabase.from("photos").update({ is_pick: false }).in("id", others);
    if (error) throw new Error(error.message);
  }
  const { error } = await supabase.from("photos").update({ is_pick: true }).eq("id", pickId);
  if (error) throw new Error(error.message);
}

/**
 * Delete a photo uploaded from this device. The database function checks the
 * delete token saved at upload time and returns the storage path so the file
 * can go too. Photos without a saved token can't be deleted from the app.
 */
export async function deletePhoto(photo: Photo): Promise<void> {
  const token = loadDeleteTokens()[photo.id];
  if (!token) throw new Error("אפשר למחוק רק תמונות שהועלו מהמכשיר הזה");

  const { data, error } = await supabase.rpc("delete_photo", {
    p_id: photo.id,
    p_token: token,
  });
  if (error) throw new Error(error.message);
  if (data === null) throw new Error("אפשר למחוק רק תמונות שהועלו מהמכשיר הזה");
  forgetDeleteToken(photo.id);

  // Best effort: delete_photo() released the file, so storage now lets it go.
  await supabase.storage.from(PHOTOS_BUCKET).remove([data as string]);
}

/** Subscribe to live inserts/updates. Returns an unsubscribe function. */
export function subscribePhotos(handlers: {
  onInsert: (photo: Photo) => void;
  onUpdate: (photo: Photo) => void;
  onDelete: (id: string) => void;
}) {
  const channel = supabase
    .channel("photos-live")
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "photos" },
      (payload) => {
        const photo = payload.new as Photo;
        if (isOwnStorageUrl(photo.url)) handlers.onInsert(photo);
      }
    )
    .on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "photos" },
      (payload) => handlers.onUpdate(payload.new as Photo)
    )
    .on(
      "postgres_changes",
      { event: "DELETE", schema: "public", table: "photos" },
      (payload) => handlers.onDelete((payload.old as { id: string }).id)
    )
    .subscribe();
  return () => {
    supabase.removeChannel(channel);
  };
}

const NAME_KEY = "trip-album:name";

export function loadSavedName() {
  try {
    return localStorage.getItem(NAME_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveName(name: string) {
  try {
    localStorage.setItem(NAME_KEY, name);
  } catch {
    /* ignore */
  }
}

/**
 * Delete tokens of photos uploaded from this device, by photo id. They are the
 * only proof of ownership: the server never shows them to anyone else.
 */
const TOKENS_KEY = "trip-album:delete-tokens";

export function loadDeleteTokens(): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(TOKENS_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeDeleteTokens(tokens: Record<string, string>) {
  try {
    localStorage.setItem(TOKENS_KEY, JSON.stringify(tokens));
  } catch {
    /* ignore */
  }
}

function saveDeleteToken(id: string, token: string) {
  writeDeleteTokens({ ...loadDeleteTokens(), [id]: token });
}

function forgetDeleteToken(id: string) {
  const tokens = loadDeleteTokens();
  delete tokens[id];
  writeDeleteTokens(tokens);
}
