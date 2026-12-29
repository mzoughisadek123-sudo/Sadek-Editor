# Sadek Editor

**An editing panel for Adobe Premiere Pro on Windows.** Review a rough cut, caption a bilingual interview or ask an assistant to place markers on your timeline. Built by [Sadek Mzoughi](https://github.com/mzoughisadek123-sudo).

**v1.39.1 · Source preview · MIT**

## Try the panel without Premiere

Use Node.js 22 or 24. From the repository root, run the following commands.

```sh
node dev/test.js
node dev/make-preview.js
node dev/serve.js 8771
```

Open [the local preview](http://127.0.0.1:8771/dev/preview.html) or [the sample edit](http://127.0.0.1:8771/dev/preview.html#gallery). You can also open the generated `dev/preview.html` directly in a browser. The preview uses simulated footage and replies. Leave credentials blank. Press Ctrl+C in the terminal when finished.

## What you can do in Premiere

| Tool | Workflow |
| --- | --- |
| Rough cut | Review suggested pauses, false starts and retakes before applying cuts to a duplicate sequence. |
| Captions | Create English, French or Arabic captions. Choose Arabic with English, or English above French, for bilingual work. |
| Timeline chat | Ask for a marker at a timecode, adjust a clip’s volume or find a spoken line. Some commands change the open sequence directly. |
| Camera sync | Match recordings using sound and review unmatched clips. |
| Full edit | Build an edit from a brief, transcripts and selected frames. Check the result and refine it. |

## Run the extension

This source release targets **Windows and Premiere Pro 24+ with CEP support**. It uses Adobe’s extension runtime, Node.js and ExtendScript. It is unsigned. Premiere compatibility varies by version.

1. Install Node.js and make `node` and `ffmpeg` available on your PATH. Use an Adobe CEP development environment that already permits unsigned extensions.
2. For the optional Adobe Podcast integration, run `npm ci --prefix client/enhance --ignore-scripts` from this folder. That feature also needs a supported Chromium browser and your own Adobe sign-in.
3. Copy the `CSXS`, `client` and `host` directories into a new folder named `%APPDATA%\Adobe\CEP\extensions\com.sadek.claudeeditor`. The manifest should sit directly inside its `CSXS` directory. If an installation already exists, back it up first and avoid mixing versions.
4. Restart Premiere, open **Window → Extensions → Sadek Editor** and choose a provider in **Settings**. Use your own Claude Code login or supported Codex CLI installation. Some tools need additional accounts, API access or local models.
5. Open a disposable project and duplicate its sequence. Start with a read-only question such as “Which clips are on V1?” Check the answer against the timeline before trying edits.

### Optional services

- Local speech recognition uses whisper.cpp. The panel looks for `whisper-cli.exe` under `%USERPROFILE%\whisper-cpp\bin\Release` or `%USERPROFILE%\whisper-cpp\cuda12\Release` and GGML models in `%USERPROFILE%\whisper-models`. Use a multilingual model for Arabic and French.
- Cloud transcription can use ElevenLabs, Gemini or Adobe Podcast. Review the speech and fallback options before processing footage.
- Music search depends on your own supported account connections and usage rights. No tracks, sound effects, AI models, third-party executables or subscription access are bundled.

## Protect your work

This panel has local file access and can run programs and modify Premiere timelines. Review scripts before approving them. Keep a separate project backup and test with non-confidential footage first.

Selected tools can send audio, transcripts, frames, file names, prompts and project context to external services. Provider fees may apply. Local transcription alone does not make AI features offline. Only use media you have permission to process.

The panel can store keys in plain text in `%APPDATA%\SadekClaudeEditor\settings.json`. Local history, cache, browser profiles, temporary bridge configuration and editing memory can also contain private data. Keep those files out of commits, screenshots and issue reports.

## Contributing

Run `node dev/test.js` before submitting a change. For a bug report, share your Premiere version, the tool you used, steps with sample footage and the expected result. Remove client details and credentials. Premiere integration and paid services require separate manual testing.

| Location | Purpose |
| --- | --- |
| `client/main.js` and `client/lib/` | Panel, editing tools, transcription and provider connections |
| `host/index.jsx` | Premiere operations in ExtendScript |
| `CSXS/manifest.xml` | CEP registration and compatibility |
| `dev/` | Browser preview and local tests |

## License

The original code is available under the [MIT License](LICENSE). The included Instagram reference material retains [its own MIT notice](client/skills/instagram/LICENSE) and [source attribution](client/skills/instagram/SOURCE.txt). Third-party services and their content remain subject to their own terms. This is an independent project.
