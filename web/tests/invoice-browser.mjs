// P06 integration: the browser uses a test Adena bridge to sign only on gnodev.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { PNG } from "pngjs";

const {
  PUPPETEER_PATH, CHROME_PATH, INVOICE_LOCAL_RPC: rpc, INVOICE_LOCAL_CHAIN: chain,
  INVOICE_LOCAL_GNOKEY: key, INVOICE_LOCAL_KEY_HOME: home, INVOICE_LOCAL_PASSWORD: password,
} = process.env;
assert.ok(CHROME_PATH && key && home && password && chain === "dev" &&
  /^http:\/\/127\.0\.0\.1:\d+$/.test(rpc), "Set test tooling and use a disposable loopback chain.");
const { default: puppeteer } = PUPPETEER_PATH
  ? createRequire(import.meta.url)(PUPPETEER_PATH) : await import("puppeteer-core");
const reserve = process.env.HOCKU_BROWSER_RESERVE === "1";
const visual = process.env.HOCKU_VISUAL;
const mobile = process.env.HOCKU_VIEWPORT === "mobile";
const realm = "gno.land/r/demo/hocku";
const liveRpc = "https://onyx.rpc.onbloc.xyz";
const base = "http://127.0.0.1:4186";
const captureDirectory = visual === "baseline" ? "baseline" : visual === "compare" ? "actual" : "e2e";
const output = new URL(`../../docs/verifikasi/evidence/P10/${captureDirectory}/`, import.meta.url);
await mkdir(output, { recursive: true });

function query(expression) {
  return execFileSync(key, ["query", "vm/qeval", "-remote", rpc, "-data", `${realm}.${expression}`], { encoding: "utf8" });
}
const identity = JSON.parse(JSON.parse(query("DeploymentIdentityJSON()").match(/\(("(?:[^"\\]|\\.)*") string\)/)[1]));
const listed = execFileSync(key, ["list", "-home", home], { encoding: "utf8" });
const owners = Object.fromEntries(["alice", "bob"].map((name) => [
  name, listed.match(new RegExp(`\\b${name}\\b[^\\n]*(g1[a-z0-9]{38})\\b`))[1],
]));

function submit(signer, request) {
  const [message] = request.messages;
  const { caller, pkg_path, func, args, send } = message.value;
  assert.equal(message.type, "/vm.m_call");
  assert.equal(caller, owners[signer]);
  assert.ok(pkg_path === realm || (reserve && pkg_path === "gno.land/r/demo/hocku_strategy_probe"));
  assert.ok(["CreateInvoice", "CancelInvoice", "PayInvoice", ...(reserve ?
    ["DeployReserve", "SweepEarnings", "ExitStrategy", "WithdrawIdle", "WithdrawGoal", "SetControl", "SetTestValue"] : [])].includes(func));
  assert.equal("networkInfo" in request, false);
  return new Promise((resolve, reject) => {
    const child = spawn(key, ["maketx", "call", "-home", home, "-remote", rpc, "-chainid", chain,
      "-gas-fee", "100000ugnot", "-gas-wanted", "25000000", "-simulate", "skip", "-insecure-password-stdin",
      "-pkgpath", pkg_path, "-func", func, "-memo", request.memo, "-send", send,
      ...args.flatMap((arg) => ["-args", arg]), signer], { stdio: ["pipe", "pipe", "pipe"] });
    let text = "";
    child.stdout.on("data", (data) => { text += String(data); });
    child.stderr.on("data", (data) => { text += String(data); });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) return reject(new Error(text));
      const hash = text.match(/TX HASH:\s+(\S+)/)?.[1];
      const height = text.match(/HEIGHT:\s+(\d+)/)?.[1];
      if (!hash || !height) return reject(new Error("Missing committed local transaction."));
      if (reserve) console.log(`${func} ${height} ${hash}`);
      resolve({ hash, height, id: text.match(/\("([^"]+)" string\)/)?.[1],
        cost: text.match(/TOTAL TX COST:\s+(-?\d+)ugnot/)?.[1] });
    });
    child.stdin.end(password);
  });
}

const server = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--mode", reserve ? "reserve-test" : "invoice-test",
  "--host", "127.0.0.1", "--port", "4186", "--strictPort"], {
  env: { ...process.env, INVOICE_LOCAL_PASSWORD: "", VITE_INVOICE_TEST_REALM_ADDRESS: identity.address },
  stdio: ["ignore", "pipe", "inherit"],
});
let browser;
let blockUnavailable = false;
let rpcUnavailable = false;
let withdrawalCost;
const errors = [];
const visualDifferences = [];
try {
  await Promise.race([
    new Promise((resolve, reject) => {
      server.stdout.on("data", (data) => { if (String(data).includes("4186")) resolve(); });
      server.once("exit", reject);
    }), sleep(10_000, undefined, { ref: false }).then(() => { throw new Error("Vite did not start."); }),
  ]);
  browser = await puppeteer.launch({ executablePath: CHROME_PATH, args: ["--no-sandbox"] });

  async function pageFor(signer) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.setViewport(mobile ? { width: 390, height: 844, deviceScaleFactor: 1 }
      : { width: 1440, height: 900, deviceScaleFactor: 1 });
    await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
    await page.setRequestInterception(true);
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", async (request) => {
      const url = new URL(request.url());
      if (url.origin !== liveRpc) { await request.continue(); return; }
      try {
        if (rpcUnavailable || (blockUnavailable && url.pathname === "/block_results")) throw new Error("Test RPC outage");
        const response = await fetch(rpc + url.pathname + url.search);
        const data = await response.json();
        if (url.pathname === "/status") data.result.node_info.network = "onyx-1";
        await request.respond({ status: response.status, contentType: "application/json",
          headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(data) });
      } catch { await request.respond({ status: 503, headers: { "access-control-allow-origin": "*" } }); }
    });
    if (!signer) return page;
    await page.exposeFunction("testSubmit", async (request) => {
      const { cost, ...result } = await submit(signer, request);
      if (request.messages[0].value.func === "WithdrawGoal") withdrawalCost = cost;
      return result;
    });
    await page.evaluateOnNewDocument((address) => {
      let connected = sessionStorage.getItem("invoice-test-connected") === "true";
      let chainId = "onyx-1";
      window.walletMode = "normal";
      window.walletRequests = [];
      window.setTestChain = (value) => {
        chainId = value;
        window.dispatchEvent(new CustomEvent("ADENA_CHANGED_NETWORK"));
      };
      const wallet = {
        GetAccount: async () => {
          await window.holdAccountRead;
          return connected ? { code: 0, data: { address, chainId } } : { code: 1000 };
        },
        GetNetwork: async () => connected ? { code: 0, data: { chainId, rpcUrl: "https://rpc.onyx.testnets.gno.land" } } : { code: 1000 },
        AddEstablish: async () => { connected = true; sessionStorage.setItem("invoice-test-connected", "true"); return { code: 0 }; },
        DoContract: async (request) => {
          window.walletRequests.push(request);
          if (window.walletMode === "hold") await new Promise((resolve) => { window.approveWallet = resolve; });
          if (window.walletMode === "decline") return { code: 4000, type: "TRANSACTION_REJECTED" };
          const data = await window.testSubmit(request);
          if (window.walletMode === "lose") return { code: 4001, type: "NETWORK_TIMEOUT" };
          return { code: 0, data };
        },
      };
      setTimeout(() => { window.adena = wallet; }, 400);
    }, owners[signer]);
    return page;
  }

  const text = (page, value) => page.waitForFunction((value) => document.body.innerText.includes(value), { timeout: 15_000 }, value);
  const button = (page, label, disabled = false) => page.waitForFunction(
    (label, disabled) => Array.from(document.querySelectorAll("button"))
      .some((el) => el.textContent.trim() === label && el.disabled === disabled), {}, label, disabled);
  async function click(page, label) {
    await button(page, label);
    const handle = await page.evaluateHandle((label) =>
      Array.from(document.querySelectorAll("button")).find((el) => el.textContent.trim() === label && !el.disabled), label);
    await handle.asElement().click();
  }
  async function shots(page, name) {
    for (const [width, height, label] of [[1440, 900, "desktop"], [390, 844, "mobile"]]) {
      await page.setViewport({ width, height, deviceScaleFactor: 1 });
      if (visual) await page.mouse.move(0, 0);
      await page.evaluate(() => document.fonts.ready.then(() => {}));
      await page.evaluate(() => window.scrollTo(0, 0));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      const normalize = visual && await page.evaluateHandle(() => {
        const undo = [];
        const style = document.createElement("style");
        style.textContent = "input { caret-color: transparent !important; }";
        document.head.append(style);
        undo.push(() => style.remove());
        for (const wallet of document.querySelectorAll('.wallet-feedback [title][aria-hidden="true"]')) {
          const children = [...wallet.childNodes];
          wallet.textContent = "g1aaaaaa…aaaaaa";
          undo.push(() => wallet.replaceChildren(...children));
        }
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const node = walker.currentNode;
          const former = node.data;
          const stable = former.replace(/g1[a-z0-9]{6}(?:…|\.{3})[a-z0-9]{6}/gi, "g1aaaaaa…aaaaaa")
            .replace(/g1[a-z0-9]{38}/gi, "g1" + "a".repeat(38))
            .replace(/\b[a-f0-9]{64}\b/gi, "0".repeat(64)).replace(/at block \d+/g, "at block 00");
          if (stable !== former) { node.data = stable; undo.push(() => { node.data = former; }); }
        }
        for (const element of document.querySelectorAll(".share-link input, .share-link img")) {
          const previous = element.style.visibility;
          element.style.visibility = "hidden";
          undo.push(() => { element.style.visibility = previous; });
        }
        return () => undo.forEach((restore) => restore());
      });
      const file = `${name}-${label}.png`;
      try {
        const actual = await page.screenshot({ path: new URL(file, output).pathname, fullPage: true });
        if (visual === "compare") {
          const expected = await readFile(new URL(`../baseline/${file}`, output));
          const before = PNG.sync.read(expected);
          const after = PNG.sync.read(Buffer.from(actual));
          if (after.width !== before.width || after.height !== before.height) {
            visualDifferences.push(`${file}: ${before.width}×${before.height} → ${after.width}×${after.height}`);
            continue;
          }
          let changed = 0;
          for (let i = 0; i < before.data.length; i += 4) {
            const different = [0, 1, 2, 3].some((channel) => Math.abs(before.data[i + channel] - after.data[i + channel]) > 2);
            if (different) {
              changed++;
              before.data.set([255, 0, 150, 255], i);
            }
          }
          if (changed) {
            await writeFile(new URL(`diff-${file}`, output), PNG.sync.write(before));
            visualDifferences.push(`${file}: ${changed} pixels above 2 channel levels`);
          }
        }
      } finally {
        if (normalize) { await normalize.evaluate((restore) => restore()); await normalize.dispose(); }
      }
    }
    await page.setViewport(mobile ? { width: 390, height: 844, deviceScaleFactor: 1 }
      : { width: 1440, height: 900, deviceScaleFactor: 1 });
  }

  const owner = await pageFor("alice");
  if (reserve) {
    const call = (signer, func, args, send = "", adapter = false) => {
      const memo = `hocku:${randomUUID()}`;
      return submit(signer, { memo, messages: [{ type: "/vm.m_call", value: {
        caller: owners[signer], pkg_path: adapter ? "gno.land/r/demo/hocku_strategy_probe" : realm,
        func, args: adapter ? args : [...args, memo], send,
      } }] });
    };
    const { id } = await call("alice", "CreateInvoice", ["22000000", "10000", "0"]);
    await call("bob", "PayInvoice", [id], "22000000ugnot");
    async function fill(label, value, index = 0) {
      await owner.evaluate((label, index) => {
        const matches = [...document.querySelectorAll("label")].filter((el) => el.textContent.trim() === label);
        matches[index]?.control?.focus();
      }, label, index);
      assert.equal(await owner.evaluate(() => document.activeElement.tagName), "INPUT", label);
      await owner.keyboard.press("Home");
      await owner.keyboard.down("Shift");
      await owner.keyboard.press("End");
      await owner.keyboard.up("Shift");
      await owner.keyboard.type(value);
    }
    const balance = (address) => BigInt(execFileSync(key,
      ["query", `bank/balances/${address}`, "-remote", rpc], { encoding: "utf8" }).match(/(\d+)ugnot/)?.[1] ?? 0);
    const summary = (values) => owner.waitForFunction((values) =>
      JSON.stringify([...document.querySelectorAll(".balances dd")].map((el) => el.textContent)) === JSON.stringify(values), {}, values);
    await owner.goto(base + "/reserve");
    await click(owner, "Connect Adena");
    await summary(["22 GNOT", "0 GNOT", "Unavailable", "Unavailable", "0 GNOT"]);
    await fill("Deployment amount (GNOT)", "22");
    await fill("Minimum net value (GNOT)", "20");
    await click(owner, "Deploy reserve");
    await summary(["2 GNOT", "20 GNOT", "20 GNOT", "0 GNOT", "0 GNOT"]);
    await button(owner, "Move earnings to goal", true);
    await fill("Idle withdrawal amount (GNOT)", "2");
    await click(owner, "Withdraw idle reserve");
    await summary(["0 GNOT", "20 GNOT", "20 GNOT", "0 GNOT", "0 GNOT"]);
    const reference = query(`GetReservePosition(address("${owners.alice}"))`).match(/test-position-[0-9]+/)[0];
    await call("alice", "SetTestValue", [reference, "21000000"], "1000000ugnot", true);
    await owner.goto(base + "/app");
    await summary(["0 GNOT", "20 GNOT", "21 GNOT", "1 GNOT", "0 GNOT"]);
    await shots(owner, "dashboard");
    await owner.goto(base + "/reserve");
    await summary(["0 GNOT", "20 GNOT", "21 GNOT", "1 GNOT", "0 GNOT"]);
    await call("alice", "SetControl", ["quote_off"], "", true);
    await click(owner, "Refresh balances");
    await summary(["0 GNOT", "20 GNOT", "Unavailable", "Unavailable", "0 GNOT"]);
    await button(owner, "Move earnings to goal", true);
    await shots(owner, "reserve-unavailable");
    await call("alice", "SetControl", [""], "", true);
    await click(owner, "Refresh balances");
    await fill("Maximum earnings (GNOT)", "1");
    await fill("Minimum payout (GNOT)", "1");
    await button(owner, "Move earnings to goal");
    await owner.evaluate(() => {
      const now = Date.now;
      window.restoreClock = () => { Date.now = now; };
      Date.now = () => now() + 60_000;
    });
    await text(owner, "The quote is stale.");
    await button(owner, "Move earnings to goal", true);
    await shots(owner, "reserve-stale");
    await owner.evaluate(() => window.restoreClock());
    await click(owner, "Refresh balances");
    await owner.evaluate(() => { window.walletMode = "hold"; });
    await click(owner, "Move earnings to goal");
    await text(owner, "Awaiting wallet approval");
    await summary(["0 GNOT", "20 GNOT", "21 GNOT", "1 GNOT", "0 GNOT"]);
    await shots(owner, "reserve-approval");
    blockUnavailable = true;
    await owner.evaluate(() => { window.walletMode = "normal"; window.approveWallet(); });
    await text(owner, "Status unknown");
    await summary(["0 GNOT", "20 GNOT", "21 GNOT", "1 GNOT", "0 GNOT"]);
    await shots(owner, "reserve-unknown");
    blockUnavailable = false;
    await click(owner, "Check transaction");
    await summary(["0 GNOT", "20 GNOT", "20 GNOT", "0 GNOT", "1 GNOT"]);
    await text(owner, "Credited to goal: 1 GNOT");
    await owner.reload();
    await text(owner, "Credited to goal: 1 GNOT");
    await text(owner, "Deployed basis: 20 GNOT");
    await text(owner, "Sent to owner wallet: 2 GNOT");
    await call("alice", "SetTestValue", [reference, "18000000"], "", true);
    await click(owner, "Refresh balances");
    await summary(["0 GNOT", "20 GNOT", "18 GNOT", "0 GNOT", "1 GNOT"]);
    await text(owner, "Strategy estimate at block");
    await shots(owner, "reserve-loss");
    await fill("Minimum payout (GNOT)", "18", 1);
    await click(owner, "Close position");
    await summary(["18 GNOT", "0 GNOT", "Unavailable", "Unavailable", "1 GNOT"]);
    await owner.goto(base + "/goal");
    await text(owner, "Total realized earnings");
    await fill("Goal withdrawal amount (GNOT)", "1.000001");
    await button(owner, "Withdraw to wallet", true);
    await fill("Goal withdrawal amount (GNOT)", "1");
    await owner.keyboard.press("Tab");
    assert.equal(await owner.evaluate(() => document.activeElement.textContent), "Withdraw to wallet");
    await shots(owner, "goal-funded");
    const before = balance(owners.alice);
    await click(owner, "Withdraw to wallet");
    await text(owner, "No funds in this goal yet.");
    await text(owner, "Sent to owner wallet: 1 GNOT");
    assert.ok(withdrawalCost);
    assert.equal(balance(owners.alice) - before, 1_000_000n - BigInt(withdrawalCost));
    await button(owner, "Withdraw to wallet", true);
    await shots(owner, "goal-empty");
    await owner.evaluate(() => window.setTestChain("gnoland-1"));
    await text(owner, "select Onyx (onyx-1)");
    assert.equal(await owner.evaluate(() => [...document.querySelectorAll("button")].some(
      (el) => el.textContent.trim() === "Withdraw to wallet" && !el.disabled)), false);
    await shots(owner, "goal-wrong-network");
    for (const width of [767, 768, 1023, 1024]) {
      await owner.setViewport({ width, height: 900, deviceScaleFactor: 1 });
      assert.equal(await owner.evaluate(() => document.documentElement.scrollWidth), width);
    }
    assert.deepEqual(errors, []);
    console.log("PASS: signed P09 reserve and goal browser flows");
  } else {
  const noWallet = await pageFor();
  await noWallet.goto(base + "/app");
  await text(noWallet, "Adena was not detected");
  await noWallet.evaluate(() => { window.sameDocument = true; });
  await click(noWallet, "Check again");
  await text(noWallet, "Adena was not detected");
  assert.equal(await noWallet.evaluate(() => window.sameDocument), true);
  await noWallet.close();

  await owner.goto(base + "/app");
  await click(owner, "Connect Adena");
  await text(owner, "No invoices yet.");
  await owner.evaluate(() => {
    window.holdAccountRead = new Promise((resolve) => { window.releaseAccountRead = resolve; });
    window.dispatchEvent(new Event("focus"));
    document.querySelector('.workspace-sidebar a[href="/invoices/new"]').click();
  });
  await button(owner, "Create invoice");
  assert.ok(await owner.$(".wallet-feedback [title]"));
  await owner.evaluate(() => window.releaseAccountRead());
  await owner.type('input[inputmode="decimal"]', "100.0000001");
  await click(owner, "Create invoice");
  await text(owner, "up to six decimal places");
  assert.equal(await owner.evaluate(() => document.activeElement.getAttribute("aria-invalid")), "true");
  await owner.keyboard.down("Control");
  await owner.keyboard.press("a");
  await owner.keyboard.up("Control");
  await owner.keyboard.type("100");
  await text(owner, "80 GNOT"); await text(owner, "20 GNOT");
  await shots(owner, "create-preview");
  await owner.evaluate(() => { window.walletMode = "hold"; });
  await click(owner, "Create invoice");
  await text(owner, "Awaiting wallet approval");
  assert.equal(await owner.$(".share-link"), null);
  await owner.evaluate(() => window.approveWallet());
  await text(owner, "Invoice created");
  await owner.waitForFunction(() => document.querySelector(".share-link img")?.naturalWidth);
  const payUrl = await owner.$eval(".share-link input", (element) => element.value);
  const receiptUrl = payUrl.replace("/pay/", "/receipt/");
  await shots(owner, "created-share");
  await owner.reload();
  await text(owner, "Invoice created");
  assert.equal(await owner.$eval(".share-link input", (element) => element.value), payUrl);
  console.log("Owner: preview, error focus, signed creation, QR and recovered payment link.");

  const client = await pageFor("bob");
  await client.goto(payUrl);
  await text(client, "80 GNOT"); await text(client, "20 GNOT");
  await button(client, "Pay invoice", true);
  await click(client, "Connect Adena");
  await button(client, "Pay invoice");
  await client.evaluate(() => window.setTestChain("gnoland-1"));
  await text(client, "select Onyx (onyx-1)");
  await button(client, "Pay invoice", true);
  assert.equal(await client.evaluate(() => window.walletRequests.length), 0);
  await client.evaluate(() => { window.setTestChain("onyx-1"); window.walletMode = "decline"; });
  await button(client, "Pay invoice");
  await shots(client, "payment-open");
  await click(client, "Pay invoice");
  await text(client, "Transaction rejected");
  assert.equal(await client.evaluate(() => window.walletRequests[0].messages[0].value.send), "100000000ugnot");

  const reader = await pageFor();
  await reader.goto(receiptUrl);
  await text(reader, "No confirmed payment");
  assert.equal(await reader.$(".share-link"), null);
  blockUnavailable = true;
  await client.evaluate(() => { window.walletMode = "lose"; });
  await click(client, "Pay invoice");
  await text(client, "Status unknown");
  await shots(client, "payment-unknown");
  await client.reload();
  await text(client, "Status unknown");
  assert.equal(await client.evaluate(() => [...document.querySelectorAll("button")].some(
    (el) => el.textContent.trim() === "Pay invoice" && !el.disabled)), false);
  await reader.reload();
  await text(reader, "No confirmed payment");
  blockUnavailable = false;
  await click(client, "Check transaction");
  await text(client, "Transaction confirmed");
  await reader.reload();
  await text(reader, "Transaction confirmed");
  assert.match(await reader.$eval('a[target="_blank"]', (element) => element.href), /^https:\/\/explorer\.example\/tx\/[A-F0-9]{64}$/);
  assert.ok((await reader.$eval(".invoice-details", (element) => element.innerText)).includes("80 GNOT"));
  await reader.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => { throw Error("denied"); } } }));
  await click(reader, "Copy link");
  await text(reader, "Select the link and copy it manually");
  assert.equal(await reader.$eval(".share-link input", (element) => element.value), receiptUrl);
  await shots(reader, "receipt");
  console.log("Client: denied signing, wrong network, lost reply, exact settlement and wallet-free receipt.");

  await click(owner, "Create another invoice");
  await owner.waitForSelector('input[inputmode="decimal"]');
  await owner.type('input[inputmode="decimal"]', "10");
  await text(owner, "8 GNOT"); await text(owner, "2 GNOT");
  blockUnavailable = true;
  await owner.evaluate(() => { window.walletMode = "lose"; });
  await click(owner, "Create invoice");
  await text(owner, "Status unknown");
  await button(owner, "Create invoice", true);
  assert.equal(await owner.$(".share-link"), null);
  assert.deepEqual(await owner.evaluate(() => window.walletRequests.map((request) =>
    request.messages[0].value.args.slice(0, 3))), [["10000000", "2000", "0"]]);
  await button(owner, "Check transaction");
  blockUnavailable = false;
  await click(owner, "Check transaction");
  await text(owner, "Invoice created");
  const canceledUrl = await owner.$eval(".share-link input", (element) => element.value);
  await owner.goto(base + "/app");
  await text(owner, "Paid");
  await text(owner, "Open");
  await shots(owner, "owner-invoices");
  await click(owner, "Cancel invoice");
  await click(owner, "Confirm cancellation");
  await text(owner, "Canceled");
  await client.goto(canceledUrl);
  await text(client, "Canceled");
  await button(client, "Pay invoice", true);

  await owner.goto(base + "/invoices/new");
  await text(owner, "Invoice created");
  await click(owner, "Create another invoice");
  await owner.waitForSelector('input[inputmode="decimal"]');
  await owner.type('input[inputmode="decimal"]', "2");
  await click(owner, "Create invoice");
  await text(owner, "Invoice created");
  const raceUrl = await owner.$eval(".share-link input", (element) => element.value);
  await owner.goto(base + "/app");
  await click(owner, "Cancel invoice");
  const nonce = `hocku:${randomUUID()}`;
  await submit("bob", { memo: nonce, messages: [{ type: "/vm.m_call", value: {
    caller: owners.bob, pkg_path: realm, func: "PayInvoice", args: [raceUrl.split("/").at(-1), nonce], send: "2000000ugnot",
  } }] });
  await click(owner, "Confirm cancellation");
  await text(owner, "The invoice is no longer open.");
  assert.equal(await owner.evaluate(() => window.walletRequests.length), 0);

  const head = (await (await fetch(rpc + "/status")).json()).result.sync_info.latest_block_height;
  const expiry = Number(head) + 4;
  const requestID = `hocku:${randomUUID()}`;
  const expired = await submit("alice", { memo: requestID, messages: [{ type: "/vm.m_call", value: {
    caller: owners.alice, pkg_path: realm, func: "CreateInvoice", args: ["1", "0", String(expiry), requestID], send: "",
  } }] });
  for (let tries = 0; tries < 20; tries++) {
    const status = (await (await fetch(rpc + "/status")).json()).result;
    if (Number(status.sync_info.latest_block_height) >= expiry) break;
    await sleep(400);
  }
  await client.goto(`${base}/pay/invoice-test/${expired.id}`);
  await text(client, "Expired"); await button(client, "Pay invoice", true);
  await client.goto(`${base}/pay/not-pinned/${expired.id}`);
  await text(client, "This page cannot verify"); await button(client, "Pay invoice", true);
  rpcUnavailable = true;
  await client.goto(payUrl);
  await text(client, "This page cannot verify");
  await button(client, "Pay invoice", true);
  rpcUnavailable = false;
  assert.deepEqual(errors, []);
  console.log("PASS: signed local create, split, reload recovery, matched receipt, cancellation, pay/cancel race and expiry; 12 composed screenshots.");
  }
  assert.deepEqual(visualDifferences, [], "Unexpected visual differences");
} finally {
  await browser?.close();
  server.kill();
}
