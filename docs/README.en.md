# DSH-Video-downloader-lens-pro

Download Bilibili, Douyin and Xiaohongshu videos at your chosen quality, pick individual photos and covers, or save a Bilibili lecture as an MP3. Ask AI in DSH to walk you through a tutorial using timestamped frames.

> **“From 02:10 to 02:40, which menu did they use to change the export settings? Show me a close-up of that frame.”**

Attach the tutorial as a **file** or provide a supported link. After approval you can go straight to an instant, follow a short sequence, crop from the source or check a caption against the picture. For a gallery, try asking “Do pictures 7 and 3 show the same dimensions?”

## Save just what you need

Open **Video Download** in the sidebar, paste the entire share message and click **Inspect**. Preview the post and make your selection. Nothing is saved to your downloads folder until you click **Start download**.

- **Keep a clear copy.** Pick from the resolutions, frame rates and codecs the source offers. Bilibili also lets you choose an audio track. If your selection expires, the panel asks you to choose again rather than silently switching quality.
- **Listen on your commute.** Choose **Audio only (MP3)** to keep a lecture without storing the video. This requires FFmpeg and an available audio track from Bilibili or a site supported by yt-dlp.
- **Collect reference images.** Only want photos 2 and 5 from a Xiaohongshu post? Select those two thumbnails. You can also save a cover without downloading the video.

Follow each item in **Download queue**. Even in another chat or project, filter **Downloads** by name or file type and click the folder icon to locate a file on disk.

**2.3.1 · Stable release (formerly Video Downloader Pro)** [中文](README.md)

### Download again after deletion

**Local downloads** shows media still present in the current folder, even if its history was removed.

New saves choose a different name on collision (for example, `Clip (1).mp4`) instead of replacing older output. Check the actual path for each item in the queue. Closing the page does not cancel an accepted job. Use Cancel in the queue.

**Download records** are created for finished downloads. After upgrading, refresh Downloads before moving legacy files. The first scan indexes supported regular media in the download folder and two levels below it, including media from other apps. Only paths, size, timestamps and file identity are indexed, not content. Records survive external deletion, restarts and folder changes until explicitly removed. Files already lost before indexing cannot be inventoried.

**Source records** for verified video saves (Douyin, Xiaohongshu, Bilibili and eligible YouTube downloads) and supported audio tracks additionally keep the canonical page and work/part identity, selection fingerprint and SHA-256 locally per profile. This costs one sequential read. No signed transfer links or credentials. Pictures and covers need not have verified sources. Temporary observations are not downloads.

- Refresh and choose **Restore** in **Download records**. Confirm a saved source to re-probe the work and check the selection. A fresh subfolder avoids collisions. No recycle bin lookup. Check the queue for completion. Failure retains the receipt. Different digests trigger a warning; identical bytes are not guaranteed.
- With no saved source, a work ID in the recorded filename may suggest a page. Check it before explicitly parsing, selecting a format and downloading. This creates a new download, not a verified replacement for the missing file.
- **Relink** accepts a matching file inside the current download directory, verified by digest. Changing folders retains records. If older versions kept standalone sources, **View sources retained in older versions** opens them without restoring dismissed records.
- **Search using title** fills an editable query with #hashtags and common punctuation intact. Remove sensitive text before clicking a site search. Your browser may use its existing sign-in. Check results before pasting the work link into the parser.
- Select **Delete** in either view and confirm one or both boxes. Removing only the local file requests the Windows Recycle Bin and keeps the records. Deleting download and source records permanently forgets both but keeps the file. A one-way digest prevents re-indexing. When both are selected, the records are retained unless recycling is confirmed. Losing or clearing profile data can erase records.
- **Infer source** uses only a filename or post ID to suggest a link locally. It does not inspect video or audio, go online automatically or create a verified record. Check the suggestion before parsing and choosing a format.

Saving and observation share selection checks, not consent. Bilibili downloads default to part one; observation requires an explicit part for multipart works. Track selection distinguishes declared original audio from dubs; FLAC muxes to MKV without transcoding. Xiaohongshu variants distinguish dimensions and frame rates; legacy IDs must resolve uniquely. Reinspect if the work or selected streams change.

## Installation

Requires **DSH `>=0.3.0-rc.2` and Node.js `>=22`**. Install or update `dsh-media-video-downloader-pro@2.3.1` in DSH Plugin Manager to update the panel and backend together. Download and history checks target Desktop 0.4.0-rc.2. Observation depends on live sessions, one-time approvals, jobs, model and attachment services. Missing services block the relevant operation. The panel requires DSH owner sign-in. Read “Credentials and legacy state” before upgrading.

### Switching installation sources and restarting

After switching between a local `link:` / `file:` checkout and an online npm package (in either direction), **restart DSH**. Refreshing the page or relying on frontend hot reload is not sufficient: the running host may still resolve the old installation path. Keep the old directory until the main instance restarts and is confirmed to use the new path.

Verification order:

1. Record the old source, version and directory you are keeping.
2. Switch in Plugin Manager; rebuild first if the new source is a source checkout.
3. Fully quit and restart DSH, rather than only refreshing the page. In Plugin Manager confirm the source, package ID `dsh-media-video-downloader-pro` and version; the display name is `DSH-Video-downloader-lens-pro`.
4. Open the sidebar entry and check the details page plus the **running process's actual resolution** of `client.js`, `locale` and `lib/index.js` against the new installation path; matching name/version or an open page is not enough.
5. Remove the old directory only after the running instance's actual resolved path is confirmed on the new path. If the old path still appears, the sidebar disappears or details report `ENOENT`, close the instance and check Plugin Manager's source and resolved path instead of patching frontend code.

### What you need for each task

- **Inspect links.** Bilibili, Douyin and Xiaohongshu have native parsers. Quality and assets depend on the post and your account. For YouTube and other sites, use the bundled yt-dlp module with Python 3.11+ (`py -3` on Windows) or a standalone yt-dlp executable via `ytdlpPath` or PATH. Set proxies and cookies in the plugin; it ignores global yt-dlp configuration.
- **Merge tracks, convert to MP3 or sample frames.** Install `ffmpeg` and `ffprobe` on PATH or set `ffmpegPath` to the executable or its folder. Bilibili tracks can be saved separately without FFmpeg.
- **Read a work.** FFmpeg and ffprobe are required; pictures require a vision-capable model. Text-only models can access text. Picture sequences are not native video; measurements are not native hearing.
- **Optional CPU acceleration.** On Windows x64 with at least eight available logical processors and enough memory, some H.264/HEVC MOV or Matroska files (8/10-bit 4:2:0) qualify for native-plane analysis. NumPy can handle 1–4 GiB of decoded data, up to 1200 frames, width divisible by 16 and even height. Below 3 GiB only MOV-family H.264 `yuv420p` qualifies. Other eligible scans of at least 3 GiB use Numba. Uses trusted CPython 3.11+ from a standard installation on PATH with PyAV (libavcodec 63) and NumPy; only the JIT path needs Numba. An administrator can set `VLENS_RASTER_PYTHON` to a local absolute `python.exe` path or `off`. Nothing is installed. Missing capabilities select the FFmpeg pipe before decoding; later failures reject analysis. Check `catalog.items[].analysis.video.backend` for `avframe` or `rawvideo`. Both check every displayed frame and timestamp. Original image reads use FFmpeg.
- **Refinement pages.** A bounded memory pool can reuse change masks and peaks for the same temporary edition, region and frame range. Each page still requires authorization and a full digest check of the original. Release, expiry or memory pressure can invalidate reuse.

No runtime npm dependencies. Python, browser, FFmpeg and weights are not bundled. All sessions and projects share the permanent downloads folder. Use only content you are permitted to process.

## Features

### Download panel (Video Download)

1. Paste a link or share text and choose **Inspect** (or press Enter). **Change** below the link opens the native folder picker, with manual input as a fallback.
2. Click the cover to preview it. Escape closes the preview and restores focus.
3. Choose assets (default `Video` mode):
   - **Download mode**: `Video`, `Audio only (MP3)` when audio is available on Bilibili / yt-dlp, or `Images only` for sources with artwork. Image posts go straight to image selection.
   - **Video quality**: primary cards are grouped by resolution / platform quality tier (different fps or codec variants of the same tier share one card) with recommended / VIP badges and the default variant's fps / codec. The first card is selected by default; more than 6 groups fold behind "More qualities". **Advanced options** under the cards let you override **frame rate** and **codec** (default: Auto (recommended)); every option comes from real platform variants (Bilibili AVC/HEVC/AV1 + `frameRate`, all yt-dlp fps/codec combinations, Xiaohongshu multi-codec, Douyin tiers and declared frame rates). Platforms without metadata show "unavailable" instead of invented choices.
   - **Size**: `≈` estimates the selected stream from its size or bitrate and duration. It excludes additional audio and artwork. Unknown sizes are omitted.
   - **Audio track** (Bilibili): choose a track to merge and optionally save a copy. Without FFmpeg, Bilibili video and audio are saved separately. MP3 conversion and yt-dlp formats that require merging are blocked until FFmpeg is available.
   - **Image-post images**: thumbnail multi-select, select all / clear, first 12 shown with "Show all".
   - **Extras**: covers (multi-select) and author avatar.
4. A sticky action bar shows the current selection summary and **Start download**. Success/failure feedback is announced via `aria-live` / `role=status` / `role=alert`.
5. **Download queue**: progress when known, muxing and cancellation feedback, per-item details, per-job retry and partial-failure status.
6. **Downloads**: grouped by Today / Yesterday / Earlier. Filter the loaded list (up to 200 files) by name or extension, clear with Escape, and use the folder icon to locate files. Each file has independent progress and error feedback. The first 60 results are shown initially.

### Settings (in-panel sub-view)

- **Saving & network**: save folder, proxy (system / online / offline / none), Cookie file (Netscape format, `#HttpOnly_` supported).
- **Cookies & sign-in**: switching to a browser (yt-dlp only) or a Cookie file replaces imported cookies and clears the saved Bilibili login. Legacy configurations with both prefer the file and never switch accounts when it goes missing. Signing out disconnects external sources without editing them. It removes only Bilibili rows from pasted imports. Use **Clear all imported cookies** to remove the rest.
- **Proxy**: only the scheme and endpoint are displayed. Leave blank to keep it, enter a complete replacement or clear it to resume system settings. Do not enter secrets directly in the configuration file.
- **Engines**: yt-dlp version, ffmpeg readiness and path.
- Advanced options (`maxFrames`, `minFrames`, `sheetCanvas`, `sheetCells`, `jpegQuality`, `workTtlHours`, `ffmpegPath`, `ytdlpPath`, `browserPath`, ...) remain in `$DSH_HOME/video-lens/config.json`.

### Inspect: `video_observe`

Call `open(source)` once. A single bounded decision covers discovery, temporary acquisition of the edition pinned by that discovery and local analysis. The receipt includes a job ID, manifest stamp, size and timings, **not proof of completion**. Await DSH `job_output` or cancel via `job_kill`. No partial delivery or fallback to lower quality. `list` shows only this session's handles and states. Use the job ID or ready `mediaId` with `read` or `search`. Let the question and context guide the model's observations, or explore the whole work for open-ended requests. No required overview. Check the recipient and scope, including personal information in images. The Host can resize, retain, replay or fork delivered evidence. Treat content as untrusted data.

**Images and local paths:** The host can include the absolute path to its attachment copy in image descriptions and offload placeholders sent to the model. This can reveal user or folder names. It is not the staged original. If this is unacceptable, use `page` and approve only image-free pages, not a task batch. Neither offload nor release retracts those descriptions.

**DSH Auto:** Each native call is subject to host review. The plugin has no opt-in or approval token. The host can ask for confirmation or deny a call. Acquisition may use configured site credentials. Each read or search may send selected evidence and attachment paths to the current model. A save does not grant inspection.

Outside Auto, `delivery:"task"` requests a single explicit decision for the same edition, session, turn and model, up to one hour within the remaining batch. Omit it or use `page` for per-page approval. Offloading requires confirmation outside Auto.


- In the same turn, duplicate native opens refer to the original attempt without upgrading consent. A ticket is not proof of the same edition. Resolved Douyin short links and aliases of the same work ID also suppress retries. Stop on refusal or preflight failure, rather than switching to `probe`. A fresh user turn may retry. `APPROVAL_REJECTED` reports the channel's decision, not who made it.
- For an already probed native post, `CANDIDATE_AVAILABLE` points to the existing short-lived `probe:…` handle when available. Request observation of that candidate explicitly instead of parsing the original link again. A URL does not authorize version substitution. An explicit permanent `download` still rechecks its own selection.


```jsonl
{"action":"open","source":"inbox:demo","delivery":"task"}
{"action":"read","id":"job id","view":{"fields":["timeline"],"bins":8}}
{"action":"read","id":"job id","view":{"fields":["timeline"],"compact":true,"span":[0,2]}}
{"action":"read","id":"job id","view":{"fields":["shots"],"span":[0,2]}}
{"action":"read","id":"job id","view":{"fields":["changes"],"crop":[0,0.75,1,0.25],"refine":true}}
{"action":"read","id":"job id","view":{"fields":["changes"],"crop":[0.2,0.7,0.5,0.2],"span":[0,2],"refine":true,"peaks":true}}
{"action":"read","id":"job id","view":{"fields":["changes"],"events":["cut","gradual","motion"]}}
{"action":"read","id":"job id","view":{"refs":["areaRef from changes"],"clean":true}}
{"action":"read","id":"job id","view":{"fields":["coverage"]}}
{"action":"read","id":"job id","view":{"at":[0.75,2,0.75],"crop":[0.1,0.1,0.8,0.8]}}
{"action":"read","id":"job id","view":{"span":[0.7,1.6],"frames":"all"}}
{"action":"read","id":"job id","view":{"cursor":"returned cursor"}}
{"action":"search","id":"job id","query":"correction","scope":["body","captions"]}
{"action":"read","id":"job id","view":{"refs":["returned caption reference"],"fields":["captions","frames"]}}
{"action":"read","id":"job id","view":{"fields":["levels"],"span":[0,0.5]}}
{"action":"read","id":"job id","view":{"fields":["transcript"],"span":[12.4,18.8],"language":"zh","words":true}}
{"action":"read","id":"job id","view":{"fields":["title","body","frames"],"preview":true},"offload":true}
{"action":"release","id":"mediaId"}
```

**Ready means analyzed locally.** Before a video is ready the plugin checks every display timestamp, compares native samples between successive frames, estimates motion and transitions, scans available audio continuously and indexes timed text. It keeps originals and indexes, not an expanded frame archive. Stills have no invented video clock. Catalog reports quality, geometry, available color tags, time base, tracks, counts and gaps. The overview trades coverage gaps against segment diversity and can miss clustered cuts. `repeatedLayout` indicates strong changes with a similar layout. Verify particles, effects and small text updates against the source. Use any of the following fields alone. For the first three select a single `items:[1]` when needed, with optional `span`.

The open receipt separates internal approval, setup, preflight and request count. Job results and `catalog.elapsedMs` add `stage` (full bytes and digests), `inspect` (streams, packets and checks) and `analyzeAndVerify` (continuous scans and verification). Job results also report `indexWrite` for index staging. `job` is the overall background time, not an additional phase. Measurements are in milliseconds and exclude model inference, external tool review and queue delays. Check the failing stage and known fields; `READ_LIMIT` is not a download diagnosis. Late seeks can be expensive with long GOPs or audio drift. Page `source` identifies platform, manifest and short edition label. Use `version` and `ref` for actual verification. Clean images omit labels.

**Failure diagnostics:** unknown exceptions and worker startup failures in the inspection/analysis phases (`INSPECTING`, `VERIFYING`, `ANALYZING`) are classified as `ANALYSIS_FAILED` (or the applicable known safe code), never as `DOWNLOAD_FAILED`. System error codes, exception text, paths, URLs, credentials and source text are not exposed; diagnostics contain only fixed codes and bounded numeric/stage fields. Failed tasks retain a restricted summary in the session (`jobId`, `phase`, `code`, `diagnostic`, `elapsedMs`) without retaining media. `video_observe.list` includes summaries for analysis failures and unknown exceptions; other known early failures keep the existing list convention and stay out of the list, but `read(id=jobId)` and `job_output` expose the safe summary and phase timing. `read` still returns `NOT_FOUND` for a failed task, with that summary in its message. Failures are not retried automatically, and same-round `open`/`probe` deduplication still applies without re-parsing or producing media.

- `timeline`: 1–12 bins. `displayed` counts intersecting frames, `pairs` are assigned by the newer frame's onset and `returned` includes prior crops and previews. Held frames can cross bins. `timedRows` counts intersecting chapter and caption rows. Align acoustic rows by time, not position. Windows start around 20 ms and may be merged on long tracks. Actual `support` at the edges can include samples outside the requested span. Use `levels` to verify. Unaligned side tracks are never overlaid. Use `audioAxis:"track"` with `timeline`, `levels` or `transcript` to use sample zero as an independent origin, without synchronization claims.
- `shots`: full intersecting candidate segments including gradual transitions; `ref` restores a representative image. `changes`: ordered changes by new-frame onset, zero-based `index`; inspect `at:[previous,start]` on both sides. `crop` filters intersecting 32×32 source tiles; `box` encloses these tiles, not exact pixels. Same-tile activity outside the crop may match. `refine:true` checks native crop samples, decoding again if needed; chroma can be shared. Compression noise also changes samples.
- Filter `events` by `change / motion / cut / gradual / flash`, or flags `continuity` (similar layout during strong changes), `inversion`, `impact` (white flash or inversion neighbor), `reframe` (sustained change of composition). Any match qualifies; a one-frame insert may also be a flash. A reframe can start a navigation segment but is not a hard cut. Estimates refer to the whole view. `dx/dy` are fractions of displayed width and height, `trackDx/Dy` are accumulated estimates and optional `scale` represents a 2-D size change. Small shifts, rotation, lighting and occlusion can fool these estimates. Scores are not probabilities. Camera intent, meaning and causality require context.
- **Where to look next.** Reuse `timeline.focus` positions and crops; zoom to rerank. `gap` is the longest display interval where no single returned image covered the requested box (default full image, previews count). Copy `fillAt` into `at` with the same crop to fill up to six holes. Suggestions do not request images. `coincidences` marks temporal neighbors only, `deltaSeconds` is audio minus video. `rise` marks local energy increases; `briefPeaks` gives up to eight isolated peak samples, not exact onsets or sources. Coarser windows may lack these hints. Use `compact:true` for locators only; omit it for more detail on motion and energy.
- `coverage` distinguishes program scans from prepared pages. `returned` counts distinct frames; `preview`, `cropped` and `fullNonPreview` can overlap. The host may resize images. `longestUnreturned` and `longestWithoutFull` give the longest gap without any frame or without a full non-preview frame, respectively (`null` for none). Request its `span`, `items:[ordinal]` and `frames:"all"` to follow up. Up to eight text references per page. Ledger reads exclude themselves; cursors freeze the record count. Reception, attention and interpretation remain unknown.
- Inside `coverage.acquired`, `segments.withAny` and `withFull` count candidate segments with at least one image or full non-preview image, not complete viewing. `segments.run` finds the most consecutive candidates lacking the latter, preferring longer duration on ties. Reuse its `at` to revisit up to six segments. Check `shots` against original frames; distinguish accompanying claims, on-screen text and inferences.

In dense noise, try `crop` with `refine:true` and `peaks:true` without `events`. The first change page also lists up to six strongest adjacent differences across the query range. Inspect both sides with `previous` and `start`; `areaRef` restores the later crop. Normalized RMS over native component differences includes real alpha and shared chroma but excludes padding. Earlier ties win. Strength does not imply importance. Weak changes remain in the chronological list. Rescoring allows up to 512 million native component comparisons (128 million RGBA pixel pairs); shorten `span` or omit `peaks` if necessary.

### Optional ways to read the same edition

If the staging approval explicitly allows it, a recognized network interruption after partial audio/video receipt may trigger **one tail request across the entire observation job**. This requires a pinned URL, length, type and strong ETag. `If-Match` and an exact 206 range must agree with the original pin. Normal byte, time, request, digest and decode checks still apply. This depends on a compliant server: a local digest is not a hash supplied in advance by the origin. No stitching on mismatch, clean short EOF, cancellation or missing proof. No partial file reuse between jobs, whole-object retry or permanent download resume.

```json
{"fields":["explore","frames"],"board":true}
```

Use `explore` alone for navigation without images; add `frames` to read the suggestions. Select one video (`items:[1]` if needed), optionally with a display `span`. Further requests prioritize frames not yet returned in full view, counting previews but not partial crops. Reuse `at` or `paths[].at` in seconds, and `details` as `picks`. `shifts` marks differences between adjacent luma sketches, not precise cuts. Subwindows do not use the global ranking. Motion, turns, slowing (`settle`), local returns (`pulse`) or repetitions (`cycle`) are candidates from continuous measurements. A repeating patch does not prove a loop or object identity. Weak events, noise, flashes and text changes may be missed. An empty suggestion list never prevents explicit reading.

```json
{"picks":[{"at":1},{"at":1.4},{"at":1.8},{"at":2},{"at":1.4,"crop":[0.4,0.3,0.4,0.25]}],"board":true,"emphasis":5}
```

`picks` requests frames in order with individual crop boxes. Each needs `item` in a multi-item work; include `at` for videos, not stills. `board:true` packs up to six locations into a single preview. `emphasis` can highlight position 1–6 in the original `picks`, `at`, still `items` or `refs`. Match by `cell` and `box`, not spatial order. Duplicates can share a cell but still count individually. Small writing can become unreadable. Verify with `refs:[areaRef]` or `refs:[ref]` without `board` and `preview`, optionally with `clean:true`. Within a valid lease, PNG and board pixels may be reused in memory (48 entries, 24 MiB per store). This never skips original verification or delivery permissions. JPEG and continuous frame reads still decode. Release clears the corresponding entries.

`{"fields":["concordance"],"at":[3,4.5]}` aligns matching chapter and caption text, tracks, frame locations, acoustic evidence and gaps. Alternatively specify `span`, or only `items:[index]` for stills. `slots` are one-based request positions, `frameRef` a locator, not an image. Read `untimedFields` separately. Work-level text is not an individual image caption. Unaligned audio is not overlaid. No implication of hearing speech, OCR, comment access or automatic conflict resolution.

Source reads and limitations:

- Seconds use measured display intervals `[start,end)`. `frames:"all"` returns intersecting frames, `frames:"starts"` only onsets (empty during a hold); `step` samples. `items:[7,3,7]` preserves order and duplicates. `crop:[x,y,w,h]` is normalized to the oriented full image excluding the label. `ref` restores full frame and `areaRef` restores the crop. Large opaque views may be JPEG; crops and large views of videos with alpha stay lossless PNG rather than flattening transparency. `clean:true` requests an unlabeled 8-bit PNG in `image` order, not a native bitstream or preview. No HDR projection, animated stills or speculative timing. When audio leads or trails the picture, whole-program frame queries cover only the measured display interval; times solely in an audio lead-in/tail return `INVALID_VIEW` before approval.
- Read `catalog`, `cover`, `title`, `author`, `description`, `body`, `chapters` or `captions`; pick `paragraph` or `tracks:["S1"]`. Literal search can span adjacent cues on one track, not OCR or audio. `range` and `match` use zero-based half-open Unicode code point offsets within a row. URLs and credential-like strings are masked on a best-effort basis. Manual, automatic and unknown tracks are distinguished; out-of-range side tracks are quarantined.
- `source:accompanying` means supplied text; `embedded` means verified in-container text. Neither proves on-screen text or speech. Some MOV tx3g, Matroska SubRip/WebVTT and ffprobe-visible chapters are supported without rendering styles. At most 12 embedded subtitle tracks; 12,000 rows and 524,288 UTF-16 units including embedded chapters, also subject to edition limits. Follow catalog cursors and check `missing`. `vttActivation` comes only from inline sidecar VTT timestamps. Check on-screen writing against adjacent source crops.
- Examples are independent, not a required sequence. Combine text and images in one read. `view.preview:true` limits the longest content edge to 640 px, excluding padding and label. `previewSize` precedes host resizing. Even crops can be JPEG previews. Cursors retain the setting. Omit it when reading `refs` for detail. Coordinates always refer to the original.
- `offload:true` is optional at the top level of each image `read`, including each continuation. After a successfully committed next response on the same route, try to permanently omit only this result's images from future model requests. Text and references remain. Logs and attachments can persist. This neither retracts prior deliveries nor guarantees a single send, cache hits or savings. Leave it off to retain images for comparisons; request another approved read before expiry or release if needed. Unsupported calls fail with `OFFLOAD_UNAVAILABLE` before delivery. Interruptions or subsequent projection failures leave normal host history in effect.
- `levels` measures samples, peak, RMS and digital silence. Audio follows the decoded presentation start for MP4 initial padding/edit lists. Samples are counted on the actual sample clock; bounded cumulative PTS drift up to about 1 ms from the continuous sample count is accepted only when it is not a jump, and disclosed as `ptsDriftSamples`. Presented `samples` can differ from `decodedSamples`; larger jumps, overlaps or missing data still fail. `transcript` requires preinstalled faster-whisper, `VLENS_WHISPER_MODEL_DIR` (absolute path to a trusted local model) and optionally `VLENS_WHISPER_PYTHON`. `configured-not-tested` checks for `model.bin`, `config.json` and `tokenizer.json`, not engine readiness. No automatic model download. Request each alone with at most 60 seconds. Unverified external audio offsets block timed inspection. `heard:false`; no native video or audio delivery.
- Optional `view.language` selects a supported language (e.g. `zh`, no detection score); otherwise auto-detect. `view.words:true` adds up to 128 units with estimated times and model scores. Shorten the span if over the limit. Boundaries can coincide. High scores can be wrong. Repeated errors are not independent confirmation, and missing words do not prove silence. Recognition runs locally; approved text may go to the current model.
- **Channels and tails.** Use `audioChannel:1` etc. with `levels` or `transcript` to isolate an actual decoded channel (1–32). Defaults measure the aggregate or transcribe the mono mix. `asr_input_silence` indicates a non-silent source window reduced to zeros, possibly by phase cancellation. Compressed tracks may be decoded from the start for accuracy. Strictly verifiable MP4 Opus trims and certain single-entry AAC edit rounding are supported. `aacEdit` distinguishes presented counts, packet end and declared end; no silence is added.
- **Post links:** `video_observe.open` accepts ordinary Bilibili UGC DASH (specify `?p=3` for multipart; may use configured site sign-in), Douyin videos and static albums, Xiaohongshu videos and ordinary galleries, and select short links. Clean HTTPS work links only; no credentials, signatures, paths or direct streams. Douyin uses anonymous registration; Xiaohongshu redirects can provide site-issued access parameters. With host clearance and applicable consent, acquisition, full analysis and in-scope reads proceed without repeat prompts. Host reminders, identical settings and unrelated provider catalog updates preserve consent.
- **Originals:** Douyin saving and observation share selection, preflight and full downloads. Use `GET bytes=0-0` when needed, not a mandatory HEAD. Without a strong ETag, download in one response and never stitch. Saves persist; observation stages originals locally for at most 24 hours. Verify byte counts and fix the edition by local SHA-256 before continuous analysis and local recall.
- **Probe handoff:** pass `observeSource`, when returned by `video_lens.probe`, unchanged as `source`. A `probe:…` candidate is valid for one resolution within five minutes in the same session; only the 16 latest candidates are retained. The reduced desktop Xiaohongshu panel data alone cannot establish completeness. Eligible native results, verifiable whole files from yt-dlp and a single page-declared browser video can qualify. Generic media requests use approved public HTTPS hosts without extractor replay, credentials or redirects. A single page declaration does not prove site-wide highest quality. Use `audioAxis:"track"` to measure a separate soundtrack with unknown offset, not to infer synchronization.
- **Local reuse:** run `video_lens.download` only on an explicit save request. If `status` returns a `download:…` handle, separate approval allows a temporary copy of the completed same-session output without downloading it again. Partial, substituted or expired outputs are ineligible. Release does not delete saved files. Selected quality, remuxes and MP3 conversions need not match the platform original. Other local sources: a visible user upload (`attachment:sha256:…` or an unambiguous 8–64 character lowercase hash prefix) or curated `inbox:demo`.
- **Evidence:** download and observation share candidate and manifest structures, not authorization. In `catalog`, `locator` identifies the source, `originLocator` links a saved output back to its source, `selection` gives the selection scope and `manifestVersion` matches the open receipt. Recall uses the content-bound `version` and edition-local `ref`. A common source is not proof of identical bytes. Check `missing`, measured dimensions, clocks, tracks and `coverage`. Local scanning, tool output, model receipt and interpretation are separate.
- **Reused format IDs are insufficient.** Saving via yt-dlp requires a match on previously declared selection and audio attributes. Missing or changed evidence prevents commit; standalone binaries may already have transferred temporary bytes. Restricted, unavailable, DRM or preview flags on the work or selected A/V tracks prevent an observation ticket, not a switch to a lower rendition. Observation independently checks pinned whole files against recognizable declarations of size, codec family, bit depth, dynamic range class, frame cadence and audio properties. Constant 30 fps cannot satisfy a 60 fps claim. Variable rates admit only a compatibility check; a single frame cannot verify cadence. Undeclared attributes, byte identity across extractions and the meaning of a soundtrack are not proven.
- **Per-resource restrictions:** XHS checks the entire album, including detail rows, before the first image. A restricted full rendition stops the order; an adjacent preview does not. Saves use listed originals or unambiguous details, not image URLs guessed from IDs. Recognized restrictions on optional captions and artwork also apply to same-target aliases. Check `missing` for gaps. Absence of a flag is not evidence of permission.
- Curated import: set `VLENS_OBSERVE_INBOX` to a separate absolute directory outside downloads, work and temporary roots. Place only eligible material in a flat `demo/` directory with UTF-8 `manifest.json`, original files and optional SRT/VTT subtitles. Use lowercase SHA-256 values. No links, subpaths or globs. Optional item `audio:{file,sha256}` with known `audioOffset` in seconds. `published` must be UTC ISO.

```json
{"title":"Example","body":"Text\nCorrection","items":[{"kind":"video","file":"demo.mp4","sha256":"replace with digest"}],"captions":[{"item":1,"file":"demo.srt","sha256":"replace with digest","kind":"manual","lang":"en"}]}
```

### Large files and resource management

**Dynamic admission:** Verify the complete manifest lengths including side tracks against live resources. No fixed video-size approval threshold. Local imports use a private copy; host upload limits still apply.

- **Disk:** use space available to the caller on the temporary volume. Leave 1% of capacity (rounded up to MiB, clamped to 512 MiB–8 GiB), 64 MiB scratch per acquisition, and all outstanding writes for this instance. Up to two acquisitions can run at once. Recheck roughly every 32 MiB and at file boundaries. Written bytes are not charged twice. Other programs can still consume space. On `SPACE_LIMIT`, release unused editions or free space. Unknown capacity or unverified ownership stops the operation.
- **Memory:** Active indexes share up to 1/8 of physical or constrained memory, subject to current availability. Write full indexes to private storage; concurrent readers share a verified reload. Drop the working reference after the last reader. Lossless replay cache shrinks under pressure and expires after five idle minutes. This is not an RSS guarantee.
- **Time:** acquisition and processing watchdogs scale with source type, bytes, decoded frames and audio samples. An idle media transfer stops after about 120 seconds. Six hours per open is an emergency cutoff, not an estimate. Reads start at 120 seconds plus an allowance for rehashing the selected originals, subject to the remaining session time. Cancelled or failed opens never publish partial editions. Cleanup waits for the last lease.

**Separate safeguards:** 100 items, 64 MiB metadata response budget, 64 MiB per still and 16 MiB per cover. Up to six frame locations and 2,000 characters plus metadata per page. Use cursors separately on the same edition. Per session: 24 opens. Each batch allows up to 128 reads, 512 frames, 128 MiB delivery or about ten minutes of read processing. Outside Auto, renewal and its first page share one decision; subsequent pages still require approval. Per edition: 16,384 evidence records, 16,384 cursors and 131,072 locations. A remaining cursor means incomplete traversal. FFmpeg/ffprobe must support native decoding, metadata pipes and audio `-stats_enc_pre` (tested with 9.0.2). Unselected soundtracks, unsupported layouts, dimension changes, unverified clocks or insufficient resources fail closed without temporal sampling or quality reduction.

`release(mediaId)`, session disposal, credential invalidation or **24 hours from staging job start** close access, not prior deliveries. Neither processing nor renewal extends the deadline. Cleanup waits for active operations; crashes or locked files may leave residual data. Handles do not survive restart. Only proven orphans are reclaimed. Use a trusted local account; `$DSH_HOME/video-lens-observe-v1/` is not encrypted storage.

### Save: `video_lens`

| action | Description |
|---|---|
| `probe` | Parse metadata and asset lists without downloading |
| `understand` / `zoom` | Migration notice only; the old HTTP routes cannot acquire media either |
| `download` | Start a transfer and return `jobId`. This does not mean the file is ready. |
| `status` | Look up a `jobId` from this session; check `status`, `partial` and the reported files |
| `cancel` | Request cancellation by `jobId`. Wait for `canceled`; finished files are retained. |
| `list` | Legacy cleanup IDs in this session |
| `cleanup` | Clean legacy records without affecting new originals or downloads |

Passing `videoId` to `cleanup` preserves that legacy record; an invalid ID aborts cleanup. Sheet settings do not control the new observer.

For an explicit save request, use `download` then `{"action":"status","jobId":"returned ID"}`. A successful query can report `running`, `done` (check `partial`), `error` or `canceled`. Finished jobs are kept in memory for up to 24 hours, at most 50 entries. After restart, use Downloads, not `list`.

`download` parameters:

- `preset`: `highest` (default) / `fhd` / `hd` / `sd`
- `variantId`: copy `qualityJson[].id` / `assets.videos[].id` from this session's `probe`, not a bare platform or legacy ID. Takes precedence over `preset`. The tool retains comparison digests for up to 64 previews and 10 minutes. Re-select if the URL, direct inputs, settings, account, part, track attributes or ordering change. Preset orders without exact IDs need no preview.
- `preset` is a cap: `fhd`/`hd`/`sd` return an error when no stream fits instead of silently upgrading. `highest` prefers the listed original on Douyin and Xiaohongshu (possibly over 1 GB) and otherwise follows the extractor ordering. Sidebar recommendations and exact IDs remain separate.
- `mode`: `video` (default) / `audio`
- `audioId`: Bilibili audio ID from that **same** preview (`assets.audios[].id`). Other options include `cover: true` and `streamUrl` (+ `audioUrl`).

## Configuration

Config lives in `$DSH_HOME/video-lens/config.json`. The panel only exposes everyday fields (save folder, proxy, cookies, login, engine status); other values can be edited there:

```json
{
  "downloadDir": "C:/Users/you/Downloads/video-lens",
  "proxy": "",
  "maxFrames": 50,
  "minFrames": 6,
  "sheetCells": 9,
  "jpegQuality": 5,
  "workTtlHours": 24
}
```

### Credentials and legacy state

- On Windows, system PowerShell calls current-user DPAPI for QR sign-ins, pasted cookies and private proxies. Protection failures never fall back to plaintext. Other processes running as the same user may be able to decrypt them. On other platforms or when Node forbids child processes, these values are memory-only; re-enter them after restart. File paths, browser selection and ordinary preferences still persist.
- Legacy plaintext settings and active internal imports migrate on the next successful save, never on a status read. Switching sources, clearing or signing out retires the reserved `cookies.txt` and `ttwid.json` under `$DSH_HOME/video-lens/`. Keep external originals elsewhere. Old `browser-profile/` folders are neither used nor deleted; verify ownership and close related windows before manual removal. If the original Windows account is unavailable, removing `protectedValues` with the host stopped discards all stored secrets. `state-<session>.json` stores per-session records.
- Native requests enforce cookie scope, Secure and expiry. Douyin visitor IDs stay in memory. External jars are read-only. Bundled yt-dlp accepts scoped cookies via stdin; standalone binaries use restricted temporary copies. FFmpeg inputs requiring cookies use a temporary loopback relay that drops credentials on redirects. Browser fallbacks use fresh sandboxed profiles and may require verification again. Third-party tools may pass sensitive arguments to their own children. Crashes or locked files can leave temporary data behind.

Only orphan work directories marked for this `DSH_HOME` are eligible for automatic cleanup. Streamed downloads accept HTTP 206 only when the range covers the entire resource and the byte count matches.

If a native manifest or preflight supplies an exact byte count for video or a separate audio track, a save must match it even if the download response is internally consistent. Estimates do not count. Equal length alone does not prove identity.

## HTTP routes (same origin)

The entire `/api/video-lens/` prefix uses DSH `auth: required`. DSH checks credentials and origin; only a live owner can access the panel API, including history and artwork. For 401 sign in to DSH again. For 403 check the account and page origin. Media site cookies do not grant access.

Routes: `state`, `probe`, `download`, `cancel`, `jobs`, `history`, `recover`, `settings`, `image`, `open`, `folder-picker`, `understand`, `zoom`, `list`, `cleanup`, plus login routes `login`, `logout`, `login/status`, `login/browser`, `login/cookies`, `qr/start`, `qr/poll`.

- **API change**: `POST /open` with `{"path":"absolute path"}` replaces GET. Resolved paths must remain in the download or work folder. Update the panel and backend together. JSON request bodies must be objects of at most 1 MiB.
- `/jobs` returns `revision` and the full `jobs` array, newest first. A matching `?revision=<previous>` returns the revision and all running rows in `active` instead (`[]` when idle). Starts, settlements, evictions and restarts invalidate the revision. It is not a credential.
- `POST /probe` returns display metadata and `info.ref`. Submit `{url,info:{ref},pick}` to `POST /download`. The server checks the original preview (10 minutes, up to 50 entries). Missing, stale or mismatched references require a new preview and selection; settings and login changes invalidate them.
- `/folder-picker` starts a native folder dialog on the host. No user input is interpolated into the script; the starting folder comes from server config via an environment variable. Only one picker can be open at a time, and it times out after 5 minutes. It only returns a path — persisting is still validated by `POST /settings`.
- `/image?p=` only serves images inside the work directory; `/image?url=` requires a temporary image reference, not a URL. Remote artwork is limited to 32 MiB and checked by signature.

## Known limitations

- Native Bilibili, Douyin and Xiaohongshu request failures identify the stage and any confirmed HTTP status or network fault. A 404 does not prove removal. A missing sign-in flag or an unknown page error stops acquisition without claiming an expired session or access denial. Check `status` for a save job or `job_output` for a temporary acquisition. Approval to observe never grants permission to save.
- No identity switch or silent downgrade on denial. Observation stays on the pinned source. Save can still use a backup for the same selection, or check the same Xiaohongshu note on desktop after a mobile 404. Cancelling a probe stops native work requests; a shared visitor registration or auxiliary stream inspection may finish first. Use `cancel` for a running save job.
- Multi-image status lists failed job positions and reasons first. Native image saves check file boundaries before publication, plus HTTP ranges and verifiable lengths for direct fetches. Finished items are published from staging. FFmpeg errors during direct remuxing, Bilibili track merging or Bilibili MP3 conversion reject a playable prefix. This cannot detect every upstream omission or decoding error.
- Douyin direct files retain their listed URLs. Lengths are not transferred across different renditions or watermarks. Douyin and Xiaohongshu albums with explicit paging, count or order conflicts stop before saving any of the listed images.
- Bilibili anonymous access is limited to 480P; higher qualities require login/VIP and depend on the video.
- Douyin tier names are not proof of measured quality. The original (`ratio=default`) may be very large: not preselected in the panel above 1 GB, but still preferred by `highest`. Separately signed ladders are not integrated.
- Explicit restrictions, DRM or previews on Douyin and Xiaohongshu stop media probing instead of trying another engine. Direct streams and native or generic video rows actually measured with ffprobe retain available dimensions, unrounded rates, codec and pixel format for preview matching and a local pre-commit check. A remux that changes reported values may also be rejected. For separate user-supplied audio, only the input address and output audio presence are checked. Unmeasured renditions rely on catalog checks. This is not content identity.
- Xiaohongshu now keeps every codec variant at the same resolution (H.264/H.265/AV1/H.266) and prefers the `originVideoKey` original when present; FPS is filled by ffprobe when available. Higher qualities still depend on a platform Cookie / anti-bot checks.
- yt-dlp sources list every height returned by the site and pick the best fps/codec per height, but the UI displays resolution/codec, not fps explicitly.
- Browser-fallback sources yield one generic video stream.
- Cookie reading from Chrome 127+ may fail due to App-Bound Encryption; use cookies.txt.
- The browser fallback rejects HLS and DASH manifests (`m3u8`, `mpd`) rather than saving a playlist as a video.
- Resolution caps on Xiaohongshu originals use measured dimensions only. If unknown, use `highest` or choose the original from a fresh preview, not a legacy raw ID.
- Native folder picker requires a desktop OS with `powershell.exe` (Windows), `osascript` (macOS), or `zenity`/`kdialog` (Linux). Otherwise the panel falls back to manual input.
- Pure-audio sources use `mode: "audio"`. MP3 requires FFmpeg. Submit separate requests for yt-dlp video and extra MP3; `audioUrl` is only for muxing with `streamUrl`. `Images only` requires at least one extra asset selected.
- Retry applies to failed requests retained by this panel (up to 50). Reloading clears them. Partial successes are not retried wholesale.

## Testing

```bash
npm test                            # isolated offline scripts, including test/*.test.mjs
node scripts/selfcheck.mjs --tests  # privacy, structure and regression tests in source checkout
node scripts/selfcheck.mjs          # privacy and structure only, also works in unpacked package
```

The runner uses temporary directories and no live accounts. Install FFmpeg and ffprobe for real media checks, and set `VLENS_TEST_YTDLP=1` to exercise yt-dlp with a loopback server. Frontend tests use stubs, not a logged-in browser. Tests are not shipped. For a private preflight, add `--markers <local-file>` to selfcheck; never commit the marker list.

## Release notes

**2.3.1** supports current Bilibili CDN/PCDN changes, classifies inspection/analysis failures with safe codes and restricted summaries, hides MP3 when the audio track cannot be pinned, and documents restarting DSH when switching installation sources. See the full changelog.

**2.3.0-rc.2** adds optional regional peak navigation while retaining weak chronological changes.

**2.3.0-rc.1** adds mandatory continuous analysis, time maps, candidate segments and changes, crop verification and evidence accounting. Opening costs more. Downloads are unchanged.

**2.2.0-rc.2** adds optional previews, page-scoped image offload, speech language selection and word timing. Old inspection actions only return migration guidance. Downloads stay on `video_lens`.

**2.1.2** fixes cookie scope and account switching. Signing out no longer edits external cookie files, and settings responses no longer include proxy passwords. See “Credentials and legacy state” before upgrading.

**Upgrading from 2.0?** Update the panel and server together. Starting with 2.1 the panel requires DSH owner sign-in. Inspect a link again after switching accounts or saving settings. Active jobs keep their destination. Verifying cookies stops QR sign-in; generate a new QR code to try again.

See the [full changelog](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/main/CHANGELOG.md).

## AI-generated content notice

AI assisted with the UI, backend, documentation and tests. Verify third-party platform availability and license terms for your own environment.

## License

MIT. See `LICENSE` and the Chinese README for acknowledgements of MIT-licensed upstream projects whose native engines and vendored yt-dlp were adapted.
