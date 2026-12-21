# trip-album

Next.js (App Router, TypeScript, Tailwind) + Supabase shared photo/video album. Hebrew, RTL, no auth.

## Features

- Landing page with live stats and a floating collage of favorite shots.
- Drag-and-drop multi-file upload with per-file captions, progress, and a remembered uploader name.
- Masonry gallery with search, type/favorite filters, per-uploader chips, and sort order.
- Lightbox with keyboard and swipe navigation, favorite, share (Web Share API or copy link), and download.
- Full-screen slideshow with Ken Burns motion, favorites-only mode, shuffle, and videos that play through.
- Realtime: new uploads and favorite changes appear on every open client without a refresh.
- Delete your own photos: the trash button appears only on photos uploaded from this device, and asks for confirmation.
- Duplicate review at `/duplicates`: photos of the same moment are grouped so you can pick the keeper. Nothing is deleted.
- Originals only: files are stored exactly as they came off the camera, never resized or re-encoded.

## Live Supabase project

Already provisioned in the "Yarin Levin" org (free plan), region `eu-west-1`.
Migrations `0001` to `0004` have been applied there. `0005_lockdown.sql` must be applied too (see Security below).

| Setting | Value |
| --- | --- |
| Project ref | `zgfkoyqlnshiivyzhumz` |
| `NEXT_PUBLIC_SUPABASE_URL` | `https://zgfkoyqlnshiivyzhumz.supabase.co` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | `sb_publishable_iDSeFwvNBfzt2aUn6amSLg_pRyT6XL9` |

The publishable key is safe to ship to the browser; row-level security and the bucket policies are what limit what it can do.

## Quality

Uploads are the original files: no compression, no resizing, no re-encoding, and the gallery serves
those same files rather than optimized derivatives. The cost is time, which the uploader is built
to absorb: files larger than 12MB upload one at a time instead of two, each step retries on network
drops, and a screen wake lock keeps a long batch alive. Supabase storage refuses anything over 50MB,
so oversized files are flagged in the picker rather than shrunk to fit.

## Local run

1. Copy `.env.local.example` to `.env.local` and fill in the two values above. The app refuses to start without them.
2. `npm install && npm run dev`

## Setting up a fresh project instead

1. Create a Supabase project.
2. In the SQL editor, run every file in `supabase/migrations/` in order (`0001` to `0005`). Together they create the `photos` table, the public `photos` storage bucket, the caption/media_type columns, realtime streaming, duplicate review, and the lockdown described below.
3. Set `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` (in `.env.local` and Vercel) to that project's URL and publishable key.

## Routes

- `/` — landing page with stats and featured photos.
- `/upload` — multi-file uploader. Each file goes to the `photos` bucket, then `add_photo()` adds its row.
- `/gallery` — filterable masonry grid of `photos`, newest first, with lightbox and favorite toggle.
- `/slideshow` — full-screen auto-advancing slideshow.

## Duplicates

`/duplicates` groups photos of the same moment so the family can choose the best one. Two signals feed it:

- **Byte-identical files** are found with no download at all. Storage already records each object's
  size and checksum, exposed by the `photo_files` view.
- **Near-identical images** (burst shots, the same scene twice) are found with a 64-bit perceptual
  hash stored in `photos.phash`. New uploads are hashed in the browser before upload; existing
  photos are hashed by the scan button on the page, which is resumable and skips anything already
  hashed. Two photos join a group when at most 8 of the 64 bits differ.

Choosing a keeper sets `is_pick` on that row and clears it on the rest of the group. No row and no
file is ever removed here. The gallery's "כווץ כפולים" toggle then shows one card per group with a
`+N` badge; turning it off shows every photo again.

Hashing decodes a 9x8 copy in memory. The stored file is never touched.

## Deleting

There is no login, so ownership is a secret delete token. When a file is uploaded, `add_photo()`
returns a random token that is saved only in that device's browser (localStorage). The gallery
shows a delete button only on photos whose token is on this device, and `delete_photo(id, token)`
checks it server-side. Tokens sit in a table the public key cannot read, so they never show up in
the gallery or in realtime events. Once the row is gone the function releases the file, which is
the only state the bucket's DELETE policy allows removing.

Photos uploaded before `0005_lockdown.sql`, or from a browser whose storage was cleared, have no
token on any device: only the owner can delete them, from the Supabase dashboard.

## Security

`0005_lockdown.sql` (run it in the SQL editor, then deploy the matching app version):

- New rows only through `add_photo()`, which checks the file is really in the bucket.
- The public key can update only `is_favorite`, `is_pick` and `phash`.
- Deletes need the device's delete token (see above).
- The bucket accepts files up to 50MB and only common photo and video types.
