# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/suneaternet/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/suneaternet/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG squeezer for 1280×720 screenshots. For every input image it
tries several colour models and filter strategies, deflates each candidate
with zlib at level 9, and writes the smallest valid PNG — pixel-perfect,
including fully transparent pixels' colour. Deterministic: two runs on the
same input produce byte-identical output.

## Run it

```sh
node main.ts
```

The harness runs `node /bot/main.ts`. It reads `/input/<id>/image.png` for
every `<id>` in `/input` and writes `/output/<id>/image.png`, creating the
output directories itself. The directories can be overridden with
`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` (defaults `/input` / `/output`).
Node 22+, standard library only — nothing is installed and no network is used.

## How it works

1. **Decode** the stored PNG (colour types 0/2/3/4/6, filters 0–4) to RGBA.
2. **Analyse** the pixels: distinct RGBA colours, whether the image is grey,
   and the alpha distribution.
3. **Colour-model reduction**, cheapest plausible first:
   - palette (colour type 3, ≤ 256 distinct RGBA colours) with a `tRNS`
     chunk trimmed to the last non-opaque entry — tried in three orderings
     (by use count, by luminance, by first occurrence), transparent entries
     first so the `tRNS` chunk stays short;
   - grey (type 0) / grey+alpha (type 4) for grey images;
   - RGB (type 2) when fully opaque, RGBA (type 6) otherwise;
   - a single transparent colour (binary alpha, all transparent pixels
     sharing one RGB) becomes type 0/2 + `tRNS` instead of an alpha channel.
4. **Filter strategies** per colour model, all computed from one shared set
   of per-row filter trials: no filtering (filter 0), adaptive per-row
   choice by least signed-byte sum, by lowest entropy, and by fewest
   distinct neighbouring byte pairs, plus fixed Paeth (filter 4). Filter 0
   is the single biggest win: on flat screenshots the raw pixel runs
   compress far better through LZ77 than any filtered form.
5. **Deflate** every candidate at zlib level 9 / memLevel 9 and keep the
   smallest PNG. Output uses only the allowed chunks (IHDR, PLTE, tRNS,
   IDAT, IEND), bit depth 8, not interlaced, one zlib stream in IDAT.

## Verification (practice set, kit `practice/`)

| instance | theme | bytes | scale bytes | points |
|----------|-------|------:|------------:|-------:|
| i001 | flat  | 12,496 | 13,547 | 718.4 |
| i002 | rich  | 52,273 | 55,063 | 700.4 |
| i003 | alpha | 108,381 | 107,892 | 663.6 |
| i004 | grey  | 110,409 | 110,521 | 667.3 |
| i005 | flat  | 16,552 | 18,669 | 742.3 |
| i006 | rich  | 183,307 | 185,295 | 673.8 |
| i007 | alpha | 60,890 | 64,285 | 701.9 |
| i008 | grey  | 24,900 | 26,807 | 714.1 |

**Practice score: 697,728** (house fixed-Paeth baseline: 420,399; the
reference optimal-parsing deflate scores ~760–790). Every output decodes
and matches the input pixels exactly, two runs are byte-identical, and one
run over all 8 images takes ~12 s (limit: 60 s).

---

Entered on [make.fun](https://make.fun/?ref=q0fbnzcq&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards
