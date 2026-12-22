# Squarecast

Squarecast turns a phone on a stand into an electronic chessboard. It watches an ordinary board, records each move, and can send the game live to a Lichess broadcast, so small club and scholastic events can be followed online without buying electronic boards.

It runs in the browser. Video never leaves the phone.

Open it at **https://prathammukewar.github.io/squarecast/** on a phone. There is a demo board if you want to see it work without a chessboard.

This is early work. The recognition has been measured on rendered games only, not yet on filmed ones, and the broadcast has been tested against a stand-in for Lichess. If you try either on a real board, a test recording (see below) is the most useful thing you can send.

## Using it

1. Put the phone on a stand above the board, or above White's side looking down, and plug it in for long games.
2. Tap **Record a game**, then mark the four corners of the squares. A small miss is corrected from the pattern of the board. It guesses which side White sits on from the starting position, and checks all 64 squares before you start.
3. Play. The status line says when it is watching, when a hand is over the board, and when it needs you. If two moves look alike it draws both on the camera picture and you tap one. You don't have to do that right away: it keeps following the game and fills in the rest when you answer. A promotion is recorded as a queen with a button to change it.
4. If the phone gets knocked, it finds the board again and goes on. If the browser closes, the home screen offers to pick the game up where it stopped.
5. At the end, pick the result and copy, download or share the PGN, or open it on Lichess for analysis. Every game is kept in **Games** on the phone.

### Broadcasting on Lichess

1. On lichess.org, create a broadcast and a round without a source URL. Add the pairings if you have them.
2. In Squarecast, sign in to Lichess under **Settings**.
3. When you enter the game details, pick the round. If the pairings are already in it, pick the game too and the names are filled in. Choose how many moves viewers should be behind.

Each phone sends only its own game, so several phones can share a round. Without a connection the moves are kept and sent when it is back. Lichess can also delay a round by a number of minutes; that is set on the round there.

**Test recording** (in Settings, off by default) also saves the camera video on the phone with each game. Share the video and its .json file to a computer and `node eval/run.js game.mp4` replays it through the recognition code and scores it against the recorded game.

## How it recognizes moves

It never tries to tell a knight from a bishop. The game starts from a known position and every later position follows from a legal move, so the only question is which legal move explains what changed on the board.

1. **Calibrate from the starting position.** Ranks 3 to 6 are empty squares, ranks 1 and 2 hold light pieces, ranks 7 and 8 dark ones. That gives live examples of empty, light and dark squares on this particular board, under this particular light, so it works with any set.
2. **Wait for stillness.** While a hand is over the board nothing is decided. When the board has been still for 0.6 s, the still frames are averaged into one picture.
3. **Score every legal move.** Compare that picture with the one taken when the last move was recorded, after removing lighting changes. The marked corners give the position of the camera, so for each legal move it can work out what the camera should see: which squares change, how far a king leans over the square behind it, and what comes into view when a piece leaves. The move that predicts the picture best wins.
4. **Record, ask or wait.** If one move clearly beats the rest, it is recorded. If two or three are close, the app shows them and a person taps one. If the board is part way through something (a captured piece lifted before the capturing piece lands, a king moved before its rook), it waits. It never guesses.
5. **Follow open questions.** Until someone answers, every possible answer is followed as a line of its own. Later moves often rule all but one out, and then the question settles itself.

The same scoring handles two moves made before the board was still (blitz), takebacks, and a player correcting their own move.

## Code

- `index.html`, `app/` the app: setup, live recording, corrections, export, the game library and the Lichess broadcast (`app/broadcast.js`, `app/lichess.js`). Recognition runs in a Web Worker (`app/worker.js`). No build step.
- `src/core/` the recognition pipeline, plain ES modules with no DOM, so it runs in the worker and in Node.
- `src/demo/` a small renderer for synthetic board footage (angled cameras, hands, shadows, noise). The app's demo board uses it, and so do the tests.
- `src/vendor/chess.js` chess rules ([chess.js](https://github.com/jhlywa/chess.js), BSD-2-Clause).
- `eval/` the evaluation harness: runs the pipeline over recorded video, or over synthetic games, and compares the result with the real game.
- `test/` unit tests.

## Running the tests

Node 20 or later, no dependencies. To try the app locally, serve the folder (for example `python3 -m http.server`) and open it in a browser.

```
npm test
node eval/synth/run.js            # synthetic video, with a results table
node eval/synth/stills.js         # many random games from still pictures, faster
node eval/run.js footage/*.mp4    # recorded games (needs ffmpeg)
```

## License

MIT
