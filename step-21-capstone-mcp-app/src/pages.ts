/**
 * The three pages a person sees while connecting this server from Claude or
 * ChatGPT. They are plain HTML with a little JavaScript that calls Better
 * Auth's endpoints on the same origin.
 *
 * Better Auth sends the browser here with a *signed* copy of the OAuth
 * request in the query string. Each page passes it back untouched as
 * `oauth_query`, so Better Auth can check the signature and carry on the
 * same authorization request.
 *
 * Nothing from the query string is written into the page as HTML: the
 * script reads it and sets textContent, so a crafted link can't inject markup.
 */

const STYLE = `
  body { font-family: system-ui, sans-serif; background: #f6f7f9; color: #1d2430; margin: 0; }
  main { max-width: 380px; margin: 8vh auto; background: #fff; padding: 28px; border-radius: 12px; box-shadow: 0 1px 4px rgba(0,0,0,.08); }
  h1 { font-size: 1.3rem; margin: 0 0 4px; } p.sub { color: #5b6472; margin: 0 0 20px; }
  label { display: block; font-size: .9rem; margin: 12px 0 4px; }
  input { width: 100%; box-sizing: border-box; padding: 9px 10px; border: 1px solid #c9ced6; border-radius: 8px; font-size: 1rem; }
  button { margin-top: 16px; width: 100%; padding: 10px; border: 0; border-radius: 8px; background: #2457d6; color: #fff; font-size: 1rem; cursor: pointer; }
  button.secondary { background: #e7eaf0; color: #1d2430; }
  .error { color: #b42318; margin-top: 12px; min-height: 1.2em; }
  .toggle { margin-top: 14px; text-align: center; font-size: .9rem; }
  .toggle a { color: #2457d6; cursor: pointer; }
  ul { padding-left: 18px; } code { background: #f0f2f5; padding: 1px 4px; border-radius: 4px; }
  p.who { font-size: .85rem; color: #5b6472; margin: 0 0 16px; } p.who a { color: #2457d6; cursor: pointer; }
`;

/**
 * "Signed in as … · Use another account", for the pages a signed-in browser
 * skips straight to. Without it, a second person on the same computer (or a
 * second app connected from the same browser) silently gets the first
 * person's account. Signing out keeps the signed OAuth request, so the
 * login page carries on the same connection for the other account.
 */
const WHO_HTML = `<p class="who" id="who-row" hidden>Signed in as <strong id="who"></strong> · <a id="switch">Use another account</a></p>`;
const WHO_SCRIPT = `
    (async () => {
      const session = await call("/get-session", null, "GET").catch(() => null);
      if (!session || !session.user) return;
      document.getElementById("who").textContent = session.user.email;
      document.getElementById("who-row").hidden = false;
      document.getElementById("switch").onclick = async () => {
        try { await call("/sign-out", {}); location.href = "/login?" + oauthQuery; } catch (err) { fail(err); }
      };
    })();`;

/** Shared helper: POST to Better Auth with the signed OAuth request, then follow its redirect. */
const CLIENT_HELPERS = `
  const oauthQuery = location.search.slice(1);
  const errorBox = document.getElementById("error");
  async function call(path, body, method = "POST") {
    const init = { method, credentials: "same-origin", headers: { "content-type": "application/json" } };
    if (method === "POST") init.body = JSON.stringify({ ...body, oauth_query: oauthQuery });
    const res = await fetch("/api/auth" + path, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error_description || "Something went wrong (" + res.status + ")");
    return data;
  }
  function follow(data) {
    if (data && data.url) { location.href = data.url; return true; }
    return false;
  }
  function fail(err) { errorBox.textContent = err.message; }
`;

function page(title: string, body: string, script: string): Response {
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom Inventory</title><style>${STYLE}</style></head>
<body><main>${body}<div id="error" class="error" role="alert"></div></main>
<script>${CLIENT_HELPERS}${script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Only our own inline script and same-origin requests; no framing.
      "content-security-policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

export function loginPage(): Response {
  return page(
    "Sign in",
    `<h1 id="heading">Sign in</h1>
     <p class="sub">to connect Stockroom Inventory</p>
     <form id="form">
       <div id="name-row" hidden><label for="name">Your name</label><input id="name" autocomplete="name" maxlength="80"></div>
       <label for="email">Email</label><input id="email" type="email" autocomplete="email" required>
       <label for="password">Password</label><input id="password" type="password" autocomplete="current-password" minlength="10" required>
       <button id="submit" type="submit">Sign in</button>
     </form>
     <div class="toggle"><a id="toggle">New here? Create an account</a></div>`,
    `
    let creating = false;
    document.getElementById("toggle").onclick = () => {
      creating = !creating;
      document.getElementById("name-row").hidden = !creating;
      document.getElementById("name").required = creating;
      document.getElementById("heading").textContent = creating ? "Create an account" : "Sign in";
      document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
      document.getElementById("password").autocomplete = creating ? "new-password" : "current-password";
      document.getElementById("toggle").textContent = creating ? "Have an account? Sign in" : "New here? Create an account";
      errorBox.textContent = "";
    };
    document.getElementById("form").onsubmit = async (e) => {
      e.preventDefault();
      errorBox.textContent = "";
      const email = document.getElementById("email").value.trim();
      const password = document.getElementById("password").value;
      try {
        const data = creating
          ? await call("/sign-up/email", { name: document.getElementById("name").value.trim(), email, password })
          : await call("/sign-in/email", { email, password });
        if (!follow(data)) errorBox.textContent = "Signed in. You can close this tab and go back to your AI app.";
      } catch (err) { fail(err); }
    };`,
  );
}

export function selectCompanyPage(): Response {
  return page(
    "Choose a company",
    `<h1>Choose a company</h1>
     <p class="sub">This connection will work in the company you choose, and see only its data. To switch later, disconnect and reconnect.</p>
     ${WHO_HTML}
     <div id="companies">Loading…</div>`,
    `${WHO_SCRIPT}
    (async () => {
      try {
        const companies = await call("/organization/list", null, "GET");
        const box = document.getElementById("companies");
        box.textContent = "";
        for (const company of companies) {
          const button = document.createElement("button");
          button.className = "secondary";
          button.textContent = company.name;
          button.onclick = async () => {
            try {
              await call("/organization/set-active", { organizationId: company.id });
              follow(await call("/oauth2/continue", { postLogin: true }));
            } catch (err) { fail(err); }
          };
          box.appendChild(button);
        }
        if (companies.length === 0) box.textContent = "You don't belong to any company yet.";
      } catch (err) { fail(err); }
    })();`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access",
    `<h1>Allow access?</h1>
     <p class="sub"><strong id="client"></strong> wants to use your Stockroom Inventory.</p>
     ${WHO_HTML}
     <p>In the company you chose, it will be able to:</p>
     <ul><li>read its stock, suppliers and purchase orders, and record stock changes and orders</li>
         <li>if you are a manager there: approve orders, change its settings and invite or remove members</li>
         <li>see your name and email</li></ul>
     <p class="sub">Requested scopes: <code id="scopes"></code></p>
     <button id="allow">Allow</button>
     <button id="deny" class="secondary">Deny</button>`,
    `${WHO_SCRIPT}
    const params = new URLSearchParams(location.search);
    const clientId = params.get("client_id") || "An app";
    let label = clientId;
    try { label = new URL(clientId).hostname; } catch {}
    document.getElementById("client").textContent = label;
    document.getElementById("scopes").textContent = params.get("scope") || "(none)";
    async function decide(accept) {
      try { follow(await call("/oauth2/consent", { accept })); } catch (err) { fail(err); }
    }
    document.getElementById("allow").onclick = () => decide(true);
    document.getElementById("deny").onclick = () => decide(false);`,
  );
}

/**
 * Where an invited person accepts an invitation (invite_member returns a
 * link here). They sign in, or create an account, with the invited email;
 * Better Auth's own accept endpoint then checks that the invitation is
 * pending and unexpired, that the signed-in email matches it, and that the
 * email is verified (requireEmailVerificationOnInvitation).
 */
export function acceptInvitationPage(): Response {
  return page(
    "Join a company",
    `<h1>Join a company</h1>
     <p class="sub">You were invited to a company on Stockroom Inventory.</p>
     <form id="form" hidden>
       <p>Sign in with the email address the invitation was sent to.</p>
       <label for="email">Email</label><input id="email" type="email" autocomplete="email" required>
       <label for="password">Password</label><input id="password" type="password" autocomplete="current-password" minlength="10" required>
       <button type="submit">Sign in</button>
     </form>
     <div id="ready" hidden>
       <p>Signed in as <strong id="who"></strong>. <a id="switch" style="color:#2457d6;cursor:pointer">Use another account</a></p>
       <button id="accept">Accept the invitation</button>
     </div>
     <p id="done" hidden></p>`,
    `
    const invitationId = new URLSearchParams(location.search).get("id") || "";
    async function api(path, body) {
      const init = { method: body ? "POST" : "GET", credentials: "same-origin", headers: { "content-type": "application/json" } };
      if (body) init.body = JSON.stringify(body);
      const res = await fetch("/api/auth" + path, init);
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error((data && (data.message || data.error_description)) || "Something went wrong (" + res.status + ")");
      return data;
    }
    async function show() {
      const session = await api("/get-session").catch(() => null);
      document.getElementById("form").hidden = !!session;
      document.getElementById("ready").hidden = !session;
      if (session) document.getElementById("who").textContent = session.user.email;
    }
    document.getElementById("form").onsubmit = async (e) => {
      e.preventDefault();
      errorBox.textContent = "";
      try {
        await api("/sign-in/email", { email: document.getElementById("email").value.trim(), password: document.getElementById("password").value });
        await show();
      } catch (err) { fail(err); }
    };
    document.getElementById("switch").onclick = async () => {
      errorBox.textContent = "";
      try { await api("/sign-out", {}); await show(); } catch (err) { fail(err); }
    };
    document.getElementById("accept").onclick = async () => {
      errorBox.textContent = "";
      try {
        await api("/organization/accept-invitation", { invitationId });
        document.getElementById("ready").hidden = true;
        const done = document.getElementById("done");
        done.hidden = false;
        done.textContent = "You joined the company. In Claude or ChatGPT, disconnect and reconnect this server, then choose the company on the sign-in page.";
      } catch (err) { fail(err); }
    };
    if (!invitationId) errorBox.textContent = "This link has no invitation in it. Ask your manager for the full link.";
    else show();`,
  );
}
