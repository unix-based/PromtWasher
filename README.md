<h1 align="center">PromtWasher</h1>

<div align="center">
  <a href="https://www.ntu.edu.sg" target="_blank">
    <img alt="NTU Deep Week Hackathon — built in 24h" src="https://img.shields.io/badge/%F0%9F%8F%86%20NTU%20Deep%20Week%20Hackathon-built%20in%2024h%20%E2%8F%B1%EF%B8%8F-7c3aed?style=for-the-badge&labelColor=0ea5e9" />
  </a>
</div>

<p align="center">
  <img src="./demo/demo.gif" alt="PromtWasher demo 1" width="100%" />
</p>

<p align="center">
  <img src="./demo/demo2.gif" alt="PromtWasher demo 2" width="100%" />
</p>

<p align="center">Browser extension that checks prompts for sensitive data before you send them 🧹</p>

## What it does

- Watches prompt boxes on supported AI chat sites.
- Sends text to your local Ollama model.
- Shows a warning when risky text is found.
- Lets you pick Ollama URL and model in the popup.

## Supported platforms

- `chatgpt.com`
- `chat.openai.com`
- `claude.ai`
- `grok.com`
- `gemini.google.com`
- `perplexity.ai`
- `copilot.microsoft.com`

## Browser support

- Chrome (Manifest V3)
- Firefox (Manifest V3, Firefox `121+`)

## Quick setup

1. Start Ollama with open CORS (⚠️important⚠️):

   ```bash
   OLLAMA_ORIGINS="*" ollama serve
   ```

   `OLLAMA_ORIGINS="*"` is the key trick here. Without it, browser pages may be blocked by CORS and the extension will not get analysis results.

2. Pull a model (example: `ollama pull llama3.2:3b`).

## Install in Chrome

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select this folder.
4. Open the extension popup, choose URL/model, and save. ✅

## Install in Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...**
3. Select this project's `manifest.json`.
4. Open the extension popup, choose URL/model, and save. ✅

Notes:
- Temporary add-ons are removed when Firefox restarts.
- This repo already includes Firefox manifest metadata (`browser_specific_settings.gecko`).

</div>

<sub>Made with ❤️ for NTU Deep Week hackathon</sub>
