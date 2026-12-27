# winky

![A math quiz in the browser, shown as protected video](assets/hero.png)

**A proof of concept for a web app whose screen can't be captured.**

### [Try it live: theabbie.github.io/winky](https://theabbie.github.io/winky/)

Open it in Chrome (desktop or Android). Try a screenshot or screen recording and the app area comes out black.

Normal web pages are easy to screenshot, record or scrape. winky shows what an app looks like when it is delivered as DRM-protected video instead of as a page: you see and use the app, but the browser's Widevine DRM refuses to let the screen be captured or recorded. It is a static site with no backend; you can also run it on localhost.

## The demo: a protected math quiz

Open the page and you get a 10-question math quiz: one question at a time, a step indicator across the top, multiple-choice answers, Back / Next, and a results screen with your score.

It looks and feels like a normal web app, but none of it is real page content. There is no text to select and no buttons to inspect. What's on screen is a live video stream:

1. The quiz is drawn on a canvas in the page, about 60 times a second.
2. Each frame is turned into video, encrypted, and played back through the browser's DRM (Widevine).
3. Your clicks, mouse movement and key presses are sent back to the quiz, which draws the next frame in response.

Because the picture is DRM-protected video, **screenshots and screen recordings of it are blocked** by the browser and operating system (the captured area comes out black). The quiz still responds to input within about 0.3 seconds.

Controls: click anything, or use the keyboard. Keys `1`-`4` (or `A`-`D`) pick an answer, arrow keys and Enter move between questions. The page fills the browser window and also works in portrait on phones. If the stream ever stalls, for example after the tab sat in the background, it restarts itself and keeps your quiz progress.

### Run it locally

```
python3 -m http.server 8000
```

Then open <http://localhost:8000> in Chrome. The video starts on its own; if your browser refuses to autoplay, you'll be asked to click once.

URL options for trying the protection levels:

| URL | Effect |
|---|---|
| `?robustness=HW_SECURE_ALL` | Require hardware DRM. Devices without it show "This device can't play protected video" instead of the app. |
| `?robustness=HW_SECURE_ALL,SW_SECURE_DECODE` | A preference order (this is also the default: hardware if available, otherwise software). |
| `?debug=1` | Shows which DRM level the device supports. |

## Good to know

- **Test credentials only.** It uses Widevine's public test license server and test key (the ones from the [Shaka Packager tutorial](https://shaka-project.github.io/shaka-packager/html/tutorials/widevine.html)). It's meant for development, not production. Your browser contacts that server to get its playback license, so the page isn't fully offline.
- **Chrome with Widevine.** Needs a browser that supports Widevine DRM and the WebCodecs API (desktop Chrome and Edge, Chrome on Android). **Safari isn't supported:** it only has Apple's FairPlay DRM, not Widevine, and the page says so instead of failing silently. Supporting it would mean adding FairPlay, which needs an Apple-issued certificate and a FairPlay license server.
- **How strong the protection is depends on the device.** Hardware-backed Widevine (security level L1) is the strongest. Chrome on a Mac, and many laptops, only have the software level (L3). By default the demo asks for hardware DRM and falls back to software where the device has none; it does not refuse the device. A page can only *ask* for a level, so a production deployment would enforce it in its license server, which the test license doesn't do.
- **What was tested.** On macOS Chrome (software DRM), the OS screenshot tool shows black, while a browser-internal capture (Playwright / DevTools) can still see the app, because it reads the browser's own rendering rather than the screen. On one Android phone, a DevTools capture of the open tab also came out black. Other devices may differ.
- **Frame size adapts to the device.** Phone hardware encoders cap the frame size (often 1920 on the long side), and "desktop site" mode asks for a very large page. The player checks what the device's encoder supports, uses hardware encoding, and shrinks the stream in steps if needed. If the encoder still can't keep up while playing, it restarts at a lower quality (down to about a third of the window size) until you reload the page. The UI just scales to fit.
- **Not a security product.** It raises the bar for casual capture; it doesn't stop someone pointing a camera at the screen. And because the quiz is rendered in the visitor's own browser, the app logic itself isn't hidden; this POC protects what is displayed.

## How it's built

| Part | What it does |
|---|---|
| `index.html` | The quiz page: sizes the video to the window, starts playback, restarts it on resize or stall, shows an error if the device can't play protected video. |
| `quiz/quiz.c` → `quiz/quiz.wasm` | The quiz itself: layout and logic written in C using [Clay](https://github.com/nicbarker/clay), compiled to WebAssembly. |
| `clay-canvas.js` | Passes input to the quiz and paints what it outputs onto a canvas. |
| `winky.js`, `mux.js` | The reusable part: turns drawn frames into an encrypted live video stream and plays it through [Shaka Player](https://github.com/shaka-project/shaka-player). Knows nothing about the quiz or Clay. |
| `test-credentials.js` | Widevine test license URL and key. |
| `vendor/clay/` | Clay's single header file (zlib license). |

To rebuild the quiz after editing `quiz/quiz.c` you need clang with the wasm32 target and `wasm-ld` (for example Homebrew `llvm`): run `quiz/build.sh`.

### Using winky for something else

Any drawing code can be streamed the same way; the quiz is just one example.

```js
import { createPlayer } from './winky.js';
import { WIDEVINE_TEST } from './test-credentials.js';

const player = createPlayer(container, {
  width: 1280, height: 720,
  drm: WIDEVINE_TEST,
  onerror: (e) => { /* e.code === 6001: device can't provide the requested DRM level */ },
  onstall: (why) => { /* stream starved or tab was hidden: player.destroy(), then create a new one */ },
  // Called once per frame, live. `inputs` holds the clicks, mouse moves and
  // key presses since the last frame, so input only affects frames drawn after it.
  draw(ctx, t, w, h, inputs) { /* paint the frame */ },
});
await player.play();
```

Other options: `fps` (60), `latency` (0.1s target delay), `segmentSeconds` (0.1), `bitrate`, and `drm.robustness`: a Widevine level or a preference-ordered list (default `['HW_SECURE_ALL', 'SW_SECURE_DECODE']`; pass `'HW_SECURE_ALL'` alone to refuse devices without hardware DRM). `await player.robustness()` tells you which level the device supports.
