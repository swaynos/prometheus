export const protectedOrigin = "https://protected.example";
export const protectedHTML = `<!doctype html><title>Protected login fixture</title>
  <button id="login-control">Log in</button><button id="account-menu" hidden>Account</button>
  <p id="private-task" hidden>Private task verified after restoration</p>
  <script>
    const signedIn = localStorage.getItem("authenticated") === "private-fixture-state";
    document.querySelector("#account-menu").hidden = !signedIn;
    document.querySelector("#private-task").hidden = !signedIn;
    document.querySelector("#login-control").hidden = signedIn;
  </script>`;

export async function installProtectedFixture(context, { delayMs = 0 } = {}) {
  const body = delayMs ? protectedHTML.replace("<script>", "<script>setTimeout(() => {")
    .replace("</script>", `}, ${delayMs});</script>`) : protectedHTML;
  await context.route("**/*", route => new URL(route.request().url()).origin === protectedOrigin
    ? route.fulfill({ contentType: "text/html", body })
    : route.abort("blockedbyclient"));
}
