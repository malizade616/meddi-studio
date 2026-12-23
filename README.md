# Meddi studio

A free Chrome extension that lets you hear videos in **Persian, Swedish or English**, whatever language they are in. No account or key needed.

## Install

1. [Download meddi-studio.zip](https://github.com/malizade616/meddi-studio/releases/latest/download/meddi-studio.zip) and unzip it.
2. Open `chrome://extensions` in Chrome on a computer.
3. Turn on **Developer mode** (top right).
4. Press **Load unpacked** and choose the `meddi-studio` folder.
5. Pin Meddi studio from the puzzle icon next to the address bar.

Keep the folder where it is: Chrome runs the extension from there. After changing files, press the reload arrow on the extension's card.

## Use

Open a video, click the Meddi studio icon, choose the language under **Translate to**, and press **Start translating**.

- **Captions, then sound**: uses the video's captions when it has them, so the voice stays in time with the picture. Without captions it listens to the sound and runs a few seconds behind.
- **Sound only**: use this when a site's captions are wrong.
- **Video language**: leave on automatic unless it guesses wrong.

First-time downloads: about 60 MB per voice, and about 400 MB for speech recognition (only for videos without captions).

## Limits

- Protected sites such as Netflix may not work.
- Everyone in the video gets the same, slightly synthetic voice.
- Loud music, strong accents and people talking over each other reduce accuracy.
- Computers without a modern graphics chip use a smaller, less accurate recognition model.

## Privacy

The video's sound never leaves your computer. Only the text of what is said goes to Google Translate. That address is not an official, documented service, so Google could limit or stop it.

## Third-party components

- ONNX Runtime Web (MIT), Transformers.js (Apache-2.0)
- piper-wasm (MIT), containing espeak-ng (GPL-3.0)
- Downloaded at first use: Piper voices, Whisper (small or base)

Voices: Ganji, Amir, NST and Joe (CC0 datasets), Linda (LJ Speech, public domain), Alma by [yeagersthlm](https://huggingface.co/yeagersthlm/piper-voice-sv-alma) (CC BY 4.0).

Source of the phonemizer: [piper-wasm](https://www.npmjs.com/package/@diffusionstudio/piper-wasm), [piper-phonemize](https://github.com/wide-video/piper-phonemize), [espeak-ng](https://github.com/rhasspy/espeak-ng). Licence texts are in `lib/`.

## Licence

Meddi studio is released under the [GNU GPL v3.0](LICENSE).
