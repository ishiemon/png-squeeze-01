# png-squeeze-01

Rewrites each 1280x720 RGBA screenshot as the smallest lossless PNG
producible with Node's standard library alone.

How it works:

- The input PNG is decoded exactly (all five PNG row filters).
- A cheaper colour representation is chosen when it is lossless: palette
  (type 3, two palette orderings tried) for images with at most 256 colours,
  grey (type 0) or grey+alpha (type 4) when R = G = B throughout, RGB
  (type 2) when fully opaque, otherwise RGBA (type 6).
- Each representation is filtered two ways (fixed Paeth, and per-row MSAD
  choice among all five filters) and deflated under a few zlib level-9
  settings; the smallest result wins.
- The winning filtered stream is then re-deflated with an optimal-parse
  deflater written for this entry (`deflate.ts`: hash-chain longest matches,
  shortest-path parsing under Huffman-derived costs, two cost re-estimation
  rounds, dynamic Huffman blocks) and kept when it is smaller still.

Everything is deterministic — fixed search limits, no clock — so two runs
write byte-identical outputs. On the kit's practice set this scores 660,417
against the house baseline's 420,399.

## About this repository

This repository is an entry for a [make.fun](https://make.fun) competition. make.fun is a contest platform where participants build software with AI assistance and compete on the quality of the result. The code here was produced as a contest submission, with AI tools used as part of the process.
