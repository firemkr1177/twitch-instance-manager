/**
 * Send-path tests, run inside Electron against a fake chat page.
 *
 * The simulate scripts cover the decision engine, which is plain Node. Nothing
 * covered the part of the app that actually types into Twitch, and every bug
 * this file asserts against was found in production instead: an account posting
 * its own message glued to another account's, the visible pane following an
 * account that never sent anything, a whole fleet frozen behind one slow send,
 * and a freshly opened slot written off as unable to talk because its composer
 * had not mounted yet.
 *
 *   npm run test:send
 */
const { app, BaseWindow } = require("electron");
const { pathToFileURL } = require("node:url");
const { join } = require("node:path");

const { ViewManager } = require("../dist/main/views.js");
const { VIEWER_PARTITION, partitionFor } = require("../dist/shared/types.js");

const FIXTURE = pathToFileURL(join(__dirname, "fixtures", "fake-chat.html")).href;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
let failed = 0;

function check(label, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

/**
 * What the page looks like from where confirmLanded stands. Printed whenever a
 * send fails, because "the message never appeared in chat" is the same sentence
 * whether chat has no lines, the wrong lines, or a notice explaining a refusal.
 */
async function dump(views, slot) {
  const view = views.chatView(slot);
  if (!view) return "no view";
  const state = await view.webContents.executeJavaScript(
    `(() => {
      const lines = document.querySelectorAll('div[data-a-target="chat-line-message"]');
      const area = document.querySelector('.chat-input');
      return {
        lines: Array.prototype.map.call(lines, function (line) { return line.textContent; }),
        notice: area ? (area.innerText || '').replace(/\\s+/g, ' ').trim() : null,
        posts: window.__posts || [],
      };
    })();`,
  );
  return JSON.stringify(state);
}

/** Everything the fake page has been asked to publish, in order. */
async function posts(views, slot) {
  const view = views.chatView(slot);
  return view.webContents.executeJavaScript("window.__posts || []");
}

/** What the composer is holding right now, placeholder excluded. */
async function composer(views, slot) {
  const view = views.chatView(slot);
  return view.webContents.executeJavaScript("window.__composerText ? window.__composerText() : null");
}

/** A slot pointed at the fixture with the given failure switched on. */
async function openSlot(views, slot, query = "") {
  const view = views.ensureChat(slot, "fixture");
  await view.webContents.loadURL(`${FIXTURE}${query ? `?${query}` : ""}`);
  return view;
}

async function run() {
  const window = new BaseWindow({ width: 900, height: 600, show: false });
  // Flipped by the test that checks a send while the operator is in the app's
  // own window, where the posting account's pane must not be pulled forward.
  let appFocused = false;
  /** When each slot was put on screen, so ordering against the fill is testable. */
  const shownAt = new Map();
  const views = new ViewManager(
    window,
    () => false,
    (slot) => shownAt.set(slot, Date.now()),
    () => appFocused,
  );

  console.log("\nA. One message per account, exactly as written");

  {
    await openSlot(views, 1);
    const result = await views.injectMessage(1, "hello chat");
    const published = await posts(views, 1);
    check("a clean send reports itself sent", result.sent === true, result.reason);
    check("the page received exactly one message", published.length === 1, JSON.stringify(published));
    check("it received the message as written", published[0] === "hello chat", JSON.stringify(published));
    check("the composer is empty afterwards", (await composer(views, 1)) === "");
    views.remove(1);
  }

  {
    // The reported bug: a previous turn left its text in the box, and the next
    // message was pasted onto the front of it and sent as one line.
    await openSlot(views, 2, `prefill=${encodeURIComponent("leftover from a failed turn")}`);
    const result = await views.injectMessage(2, "second message");
    const published = await posts(views, 2);
    check(
      "a box holding leftover text still sends",
      result.sent === true,
      result.sent ? undefined : `${result.reason} :: ${await dump(views, 2)}`,
    );
    check(
      "the leftover text is not glued to the message",
      published.length === 1 && published[0] === "second message",
      JSON.stringify(published),
    );
    views.remove(2);
  }

  {
    // The same bug in its natural sequence: one send fails, the next must not
    // carry the failed one's words.
    const view = await openSlot(views, 3, "dead=1");
    const first = await views.injectMessage(3, "this one never sends");
    await view.webContents.executeJavaScript("window.__dead = false; true");
    const second = await views.injectMessage(3, "this one should");
    const published = await posts(views, 3);
    check("a swallowed send is reported as not sent", first.sent === false, first.reason);
    check("the box is empty after the failure", (await composer(views, 3)) === "");
    check("the next send goes through", second.sent === true, second.reason);
    check(
      "the next message carries nothing from the failed one",
      published.length === 1 && published[0] === "this one should",
      JSON.stringify(published),
    );
    views.remove(3);
  }

  console.log("\nB. A composer that is not there yet");

  {
    await openSlot(views, 4, "mount=2500");
    const startedAt = Date.now();
    const result = await views.injectMessage(4, "waited for the box");
    const took = Date.now() - startedAt;
    const published = await posts(views, 4);
    check("a late composer is waited for, not written off", result.sent === true, result.reason);
    check("the message still arrives intact", published[0] === "waited for the box", JSON.stringify(published));
    check("the wait was actually paid", took >= 2500, `${took}ms`);
    views.remove(4);
  }

  {
    await openSlot(views, 5, "cooldown=1");
    const result = await views.injectMessage(5, "into slow mode");
    check("slow mode is refused rather than waited out", result.sent === false, result.reason);
    check("the refusal names slow mode", /slow mode/.test(result.reason || ""), result.reason);
    check("nothing was typed into the box", (await composer(views, 5)) === "");
    views.remove(5);
  }

  console.log("\nC. Submitting without a send button, and not at all");

  {
    await openSlot(views, 6, "nobutton=1");
    const result = await views.injectMessage(6, "enter only");
    const published = await posts(views, 6);
    check("a composer with no send button still posts", result.sent === true, result.reason);
    check("through Enter, once", published.length === 1 && published[0] === "enter only", JSON.stringify(published));
    views.remove(6);
  }

  {
    await openSlot(views, 7, "dead=1");
    const result = await views.injectMessage(7, "goes nowhere");
    check("a box that never sends is reported as not sent", result.sent === false, result.reason);
    check("and is left empty for the next turn", (await composer(views, 7)) === "", await composer(views, 7));
    views.remove(7);
  }

  console.log("\nD. Two accounts sending at once");

  {
    await openSlot(views, 8);
    await openSlot(views, 9);
    const [first, second] = await Promise.all([
      views.injectMessage(8, "message from account eight"),
      views.injectMessage(9, "message from account nine"),
    ]);
    const eight = await posts(views, 8);
    const nine = await posts(views, 9);
    check("both sends report themselves sent", first.sent && second.sent, `${first.reason || ""} ${second.reason || ""}`);
    check(
      "account eight posted only its own message",
      eight.length === 1 && eight[0] === "message from account eight",
      JSON.stringify(eight),
    );
    check(
      "account nine posted only its own message",
      nine.length === 1 && nine[0] === "message from account nine",
      JSON.stringify(nine),
    );
    views.remove(8);
    views.remove(9);
  }

  {
    // Confirmation is a read and runs outside the send lock. Two sends against a
    // page that takes a second to echo should overlap through that wait rather
    // than queue behind it, which is what used to freeze the whole fleet.
    await openSlot(views, 10, "echo=1000");
    await openSlot(views, 11, "echo=1000");
    const startedAt = Date.now();
    const results = await Promise.all([
      views.injectMessage(10, "overlapping one"),
      views.injectMessage(11, "overlapping two"),
    ]);
    const took = Date.now() - startedAt;
    check("both slow-echo sends land", results.every((r) => r.sent), JSON.stringify(results));
    check(
      "the second did not queue behind the first's confirmation",
      took < 4000,
      `${took}ms for two sends that each wait ~1s to be echoed`,
    );
    views.remove(10);
    views.remove(11);
  }

  console.log("\nE. Messages that are awkward to carry");

  {
    // Everything a real message can contain and the injected scripts have to
    // survive: quotes that would close a string, a backslash, regex
    // metacharacters, and an emote code.
    const awkward = `he said "it's 100%" \\ back // (mid) [KEKW] ?? 🤣`;
    await openSlot(views, 12);
    const result = await views.injectMessage(12, awkward);
    const published = await posts(views, 12);
    check("an awkward message sends", result.sent === true, result.reason);
    check("and arrives unmangled", published.length === 1 && published[0] === awkward, JSON.stringify(published));
    views.remove(12);
  }

  {
    // Twitch's refusals are read out of the panel around the composer, and the
    // words it uses are ordinary English. A message using one of them must not
    // be mistaken for Twitch explaining why it refused that same message.
    await openSlot(views, 13);
    const result = await views.injectMessage(13, "wait did that guy just get banned");
    check("a message using Twitch's own refusal words still counts as sent", result.sent === true, result.reason);
    views.remove(13);
  }

  {
    await openSlot(views, 14);
    const wanted = ["first", "second one", "third and last"];
    const results = [];
    for (const message of wanted) results.push(await views.injectMessage(14, message));
    const published = await posts(views, 14);
    check("three messages in a row all send", results.every((r) => r.sent), JSON.stringify(results));
    check("in order, with nothing merged", JSON.stringify(published) === JSON.stringify(wanted), JSON.stringify(published));
    views.remove(14);
  }

  {
    // The regression that got past every other check here and only showed up
    // against real Twitch: filling a composer the browser has not focused
    // silently does nothing, and a chat view can only be focused once it is
    // attached to the window. So the account has to be on screen before its
    // message is written, never after.
    await openSlot(views, 17);
    shownAt.clear();
    const result = await views.injectMessage(17, "shown before typed");
    const filledAt = await views.chatView(17).webContents.executeJavaScript("window.__firstTextAt");
    check("the account is brought forward before anything is typed into it", shownAt.has(17), JSON.stringify([...shownAt]));
    check(
      "and forward first, not after the box was filled",
      typeof filledAt === "number" && shownAt.get(17) <= filledAt,
      `shown ${shownAt.get(17)}, filled ${filledAt}`,
    );
    check("the send itself still lands", result.sent === true, result.reason);
    views.remove(17);
  }

  console.log("\nF. The operator is using the app");

  {
    await openSlot(views, 15);
    appFocused = true;
    const result = await views.injectMessage(15, "posted quietly");
    appFocused = false;
    const published = await posts(views, 15);
    check("a send still goes through while the app has the keyboard", result.sent === true, result.reason);
    check("and says the pane was left alone", result.shown === false, JSON.stringify(result));
    check("the message is intact", published[0] === "posted quietly", JSON.stringify(published));
    views.remove(15);
  }

  {
    // A chat page that never mounts a composer must give up inside its budget
    // rather than hanging the turn, and must not take the send lock to do it.
    await openSlot(views, 16, "mount=600000");
    const startedAt = Date.now();
    const result = await views.injectMessage(16, "into the void");
    const took = Date.now() - startedAt;
    check("a composer that never arrives is given up on", result.sent === false, result.reason);
    check("inside the wait budget", took < 12000, `${took}ms`);
    check("with a reason that names the box", /chat box|signed out/i.test(result.reason || ""), result.reason);
    views.remove(16);
  }

  console.log("\nG. The stream player follows a signed-in session");
  {
    // The player applies Twitch's mature-content gate to its own session. A
    // fresh anonymous partition is never signed in, which is what put "You
    // must log in or create an account to continue" over the preview.
    const anonymous = views.ensureStream("firemkr");
    check("an unqualified call still uses the viewer partition", views.streamPartition() === VIEWER_PARTITION, String(views.streamPartition()));

    const account = partitionFor(3);
    const signedIn = views.ensureStream("firemkr", account);
    check("a signed-in slot's partition is adopted", views.streamPartition() === account, String(views.streamPartition()));
    check("and the view is rebuilt, because a partition is fixed at construction", signedIn !== anonymous);
    // close() is graceful: destruction lands a tick or two later, and the
    // getter stops returning a webContents once it has.
    const gone = (view) => !view.webContents || view.webContents.isDestroyed();
    for (let i = 0; i < 20 && !gone(anonymous); i += 1) await delay(50);
    check("the old player is closed rather than left running", gone(anonymous));

    const again = views.ensureStream("firemkr", account);
    check("the same partition reuses the view rather than reloading the player", again === signedIn);
    views.layout();
    check("layout still places the rebuilt player", views.streamPartition() === account);
  }

  console.log(`\n${passed} passed, ${failed} failed.\n`);
  window.destroy();
  app.exit(failed === 0 ? 0 : 1);
}

app.whenReady().then(() =>
  run().catch((err) => {
    console.error(err);
    app.exit(1);
  }),
);
