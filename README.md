# Libby Audiobook Downloader

A Chrome extension to download audiobooks from Overdrive/Libby for offline listening.

![Download in progress](images/in-progress-2.png)

## Installation

### For End Users

1. Download or clone this repository
2. Open Chrome and navigate to `chrome://extensions/`
3. Enable **Developer mode** (toggle in the top right corner)
4. Click **Load unpacked**
5. Select the `libby-web-fetch` folder

The extension icon will appear in your toolbar. It shows a green dot when you're on a compatible Libby audiobook page.

### Updating the Extension

When you pull new changes, reload the extension in Chrome:

1. Open `chrome://extensions/`
2. Find **Libby Audiobook Downloader** and click the refresh icon (↺)
3. Refresh any open Libby tabs to pick up content script changes

## Usage

1. Open [Libby](https://libbyapp.com) and navigate to an audiobook you have checked out
2. Open the audiobook player (URL will be like `*.listen.overdrive.com` or `libbyapp.com/open/loan/...`)
3. Click the extension icon in your toolbar

![Start download popup](images/start-download.png)

4. Review the book details:
   - **Book Title**: Detected from the page
   - **Duration**: Total audiobook length
   - **Expected Files**: Number of audio files (parts) in the book
   - **Download Folder Name**: Customize if desired

5. Choose a **download mode**:
   - **Listen along** (default): you press Play and set 2.0x speed yourself, then listen. The extension only captures each audio part as it plays. Takes as long as the book.
   - **Skip through**: the extension restarts the audiobook and scrubs through it automatically, grabbing every part quickly.

6. Click **Start Download**

**Listen along** mode:
- After you start, the popup shows instructions: press Play, set 2.0x speed, and keep the tab open.
- The extension does not control the player and injects nothing into the page — it only listens for (and downloads) each audio part as it's requested.
- Keep the tab open for the full length of the book (you can mute the tab to keep it quiet).
- You'll get exactly the parts you played; if you stop early, the book is a partial download.

**Skip through** mode:
- Restart the audiobook from the beginning
- Automatically scrub through the book (advancing 15 seconds at a time)
- Download each audio file as it's requested

### Progress Tracking

Progress is shown in the popup and on the extension icon badge:

![Popup progress](images/in-progress.png)

The toolbar badge shows an ellipsis (…) while downloading and a checkmark (✓) when complete. Open the popup for detail:
- Number of files downloaded vs. expected
- A stop button to cancel (during download)

### Downloaded Files

Files are saved to your Downloads folder in a subdirectory named after the book:

```
~/Downloads/free-my-search-for-meaning/
  ├── free-my-search-for-meaning-001.mp3
  ├── free-my-search-for-meaning-002.mp3
  ├── free-my-search-for-meaning-003.mp3
  └── ...
```

## How It Works

The extension works by intercepting the audio file requests that the Libby player makes:

1. **Content Script** (`src/content.js`): Runs on Libby pages and extracts book metadata. In "skip through" mode it also controls the player to scrub; in "listen along" mode it does not touch the player at all.
2. **Background Service Worker** (`src/background.js`): Intercepts network requests to audio CDN domains and triggers downloads
3. **Popup** (`popup.html`, `src/popup.js`): User interface for choosing the mode and starting/stopping downloads

The audio files are served from Overdrive's CDN with signed URLs that don't require additional authentication once you have a valid library loan.

## Development

### Prerequisites

- Node.js (for type checking)
- pnpm (or npm/yarn)

### Setup

```bash
# Install dependencies (optional, only needed for type checking)
pnpm install
```

### Project Structure

```
libby-web-fetch/
├── manifest.json      # Extension manifest (MV3)
├── popup.html         # Popup UI
├── src/
│   ├── background.js  # Service worker - intercepts requests, manages downloads
│   ├── content.js     # Content script - controls Libby player
│   └── popup.js       # Popup logic
├── icons/             # Extension icons (SVG)
└── images/            # Screenshots for README
```

### Making Changes

1. Edit files in `src/` (plain JavaScript with JSDoc type annotations)
2. Reload the extension in `chrome://extensions/` (click the refresh icon)
3. Refresh the Libby page to pick up content script changes

### Type Checking

The project uses JSDoc annotations for TypeScript-style type checking without a build step:

```bash
pnpm run check
```

### Key Files

- **`manifest.json`**: Defines permissions, content scripts, and service worker
- **`src/background.js`**: 
  - Listens for audio requests via `chrome.webRequest`
  - Downloads files via `chrome.downloads`
  - Uses `chrome.declarativeNetRequest` to block duplicate requests
- **`src/content.js`**:
  - Extracts book info from `window.BIF` (Libby's internal state)
  - In skip-through mode, automates the player (restart, advance 15 seconds)
  - In listen-along mode, injects nothing — the popup shows instructions (no player control)

## Troubleshooting

### Downloads not starting
- Make sure you're on an audiobook player page (`*.listen.overdrive.com` or `libbyapp.com/open/loan/...`)
- Try refreshing the page and restarting the download

### Missing files
- The extension shows expected vs. actual file count
- Some books may have slightly different counts due to how chapters are split
- In **listen along** mode, missing files are expected if you stopped early or skipped ahead — rewind and replay from the start, or use **skip through** mode to backfill the whole book

### Duplicate files
After download, you can remove duplicates with:
```bash
cd ~/Downloads/your-book-folder
md5 -r *.mp3 | sort | uniq -w32 -d | cut -d' ' -f2 | xargs rm
```

### Reporting a bug
If a book fails to download, click **Download Logs** in the extension popup and attach the generated `.txt` file to your bug report. The logs include the spine/manifest data, scrubbing progress, and any missing files, which makes diagnosing issues much faster.

## License

MIT
