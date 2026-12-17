  const installKey = "__SPOTCENSOR_INSTALL_KEY__";
  let session = null;
  let openingSession = null;

  function openSession() {
    if (!openingSession) {
      openingSession = (async () => {
        if (!/^[0-9a-f]{64}$/.test(installKey)) throw new Error("SpotCensor extension needs provisioning");
        const response = await fetch(API_BASE + "/api/session", {
          method: "POST",
          headers: { "X-SpotCensor-Key": installKey },
          cache: "no-store",
          redirect: "error",
        });
        if (!response.ok) throw new Error("SpotCensor authentication failed");
        const result = await response.json();
        if (!/^[0-9a-f]{64}$/.test(result.session)) throw new Error("Invalid SpotCensor session");
        session = result.session;
        return session;
      })().finally(() => { openingSession = null; });
    }
    return openingSession;
  }

  async function localFetch(path, options) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = session || await openSession();
      const response = await fetch(API_BASE + path, {
        ...options,
        headers: { ...options.headers, "X-SpotCensor-Session": current },
        cache: "no-store",
        redirect: "error",
      });
      if (response.status !== 401) return response;
      if (session === current) session = null;
      if (attempt === 1) return response;
    }
  }
