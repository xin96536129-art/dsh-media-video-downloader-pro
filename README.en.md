# DSH-Video-downloader-lens-pro

**Save videos from the sidebar. Ask AI to revisit the details in chat.**

Keep a whole lesson or find the exact button the instructor clicked. These are separate actions: the sidebar saves your selection to disk, while chat can inspect a temporary copy by time, shot or region without adding it to your downloads.

[中文](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/main/README.md) · [Full guide](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/main/docs/README.en.md) · [Latest release](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/latest)

## Save what you need

Open **Video Download** in the DSH sidebar → paste a link or share message → **Inspect** → preview and select items → **Start download**.

- **Video:** Choose from available resolutions, frame rates and codecs. If the selected format expires, the panel asks you to choose again instead of silently switching quality.
- **Images and audio:** Pick individual gallery images, save just the cover or convert a lecture with an eligible audio track to MP3.
- **History:** Follow progress in **Download queue** and locate files in **Downloads**. If a file goes missing, a saved source can help you fetch it again. A changed or unavailable post may prevent recovery of the original edition.

| Source | Options |
|---|---|
| Bilibili | Choose quality and audio track; save video, covers or MP3 |
| Douyin and Xiaohongshu | Select videos, galleries and covers offered by the post |
| YouTube and other sites | yt-dlp covers 1,000+ sites; availability varies |

Available formats depend on the post, account permissions and site restrictions. Not every downloadable link supports AI inspection.

## Ask AI to check a moment

Upload a video in chat or share a supported Bilibili, Douyin or Xiaohongshu link. With your approval, the plugin analyzes the full video locally, helping AI locate shots, motion and brief changes, then revisit the same source edition as needed.

**Learn a workflow**

```text
Between 02:10 and 02:40, which menu did the instructor open? Zoom in and compare the export settings before and after the change.
```

**Investigate a flicker**

```text
Did an error flash in the top-right corner after I clicked Save? Compare consecutive frames around the change and give me the timestamp.
```

You can also compare captions, audio levels and visual changes or inspect details across gallery images. A full local scan does not mean the model saw every frame. Audio measurements and transcripts are not the same as hearing the soundtrack.

## Installation

Look for `dsh-media-video-downloader-pro` (formerly Video Downloader Pro) in DSH Plugin Manager. The package ID is unchanged. The panel requires DSH owner sign-in.

**Restart DSH after switching installation sources.** When moving between a local `link:` / `file:` checkout and an online package (or back), a page refresh or hot reload does not guarantee that the running host resolves the new path. Restart, confirm the source, name and version in Plugin Manager, and check that **the current process actually resolves the new installation path** before deleting the old directory. Otherwise the host may keep the old path, causing the sidebar entry to disappear or the details page to miss `client.js` / `locale`. Recheck after restarting for same-source upgrades too.

- **Requirements:** DSH ≥ 0.3.0-rc.2 and Node.js ≥ 22. The bundled yt-dlp needs Python 3.11+.
- **Optional features:** Video inspection requires FFmpeg and ffprobe. Images require a vision-capable model. Merging tracks and creating MP3 files require FFmpeg.

## Privacy and permissions

Only process material you have permission to use. Saving and inspection require separate authorization. Temporary access lasts up to 24 hours. Approved images, text and attachment paths may be sent to the current model provider and retained in chat. Releasing the source does not retract earlier deliveries.

The first refresh of **Downloads** indexes recognized media in the download folder and two levels below, including files saved by other apps. Removing a file and forgetting its record are separate choices.

## Testing and reference

[Full guide: sign-in, recovery, tools and API](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/main/docs/README.en.md) · [Developer tests](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/main/docs/README.en.md#testing)

## Release notes

[2.3.1](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/tag/v2.3.1) fixes current Bilibili CDN compatibility, failure diagnostics and the audio-option boundary, and updates the installation-switching guide. [2.3.0](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/tag/v2.3.0) adds continuous analysis, same-edition recall and download source recovery. [Full changelog](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/main/CHANGELOG.md)

MIT license. Thanks to [dsh-media-downloader](https://github.com/lohana20061023-29/dsh-media-downloader), [dsh-media-grabber](https://www.npmjs.com/package/dsh-media-grabber) and [dsh-yt-downloader](https://github.com/stallenlu/dsh-yt-downloader). AI assisted with the interface, code, documentation and tests.
