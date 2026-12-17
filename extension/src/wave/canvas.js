  function initCanvasBlobs(width, height) {
    canvasBlobs = [
      { x: width * 0.25, y: height * 0.45, vx: 0.38, vy: 0.24, r: Math.max(width, height) * 0.42 },
      { x: width * 0.65, y: height * 0.35, vx: -0.32, vy: 0.29, r: Math.max(width, height) * 0.38 },
      { x: width * 0.5, y: height * 0.72, vx: 0.26, vy: -0.34, r: Math.max(width, height) * 0.36 },
      { x: width * 0.82, y: height * 0.65, vx: -0.25, vy: -0.22, r: Math.max(width, height) * 0.32 },
    ];
  }

  function stopCanvasLoop() {
    if (animFrameId) {
      cancelAnimationFrame(animFrameId);
      animFrameId = 0;
    }
    if (canvasResizeObserver) {
      canvasResizeObserver.disconnect();
      canvasResizeObserver = null;
    }
  }

  function shouldAnimateCanvas() {
    return (
      !document.hidden &&
      waveSessionActive &&
      !isCollapsed &&
      Boolean(Spicetify?.Player?.isPlaying?.())
    );
  }

  function startCanvasLoop() {
    stopCanvasLoop();
    const hero = document.getElementById(HERO_ID);
    const canvas = hero?.querySelector(".scw-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(96, Math.floor(rect.width * 0.5));
      const h = Math.max(240, Math.floor(rect.height * 0.5));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        initCanvasBlobs(w, h);
      }
    };

    resize();
    if (typeof ResizeObserver === "function") {
      canvasResizeObserver = new ResizeObserver(() => {
        resize();
        if (!animFrameId) {
          drawCanvasFrame(0);
        }
      });
      canvasResizeObserver.observe(canvas);
    }

    const drawCanvasFrame = (dtSec) => {
      const palette = MOOD_PALETTES[waveState.mood] || MOOD_PALETTES.balanced;
      const isPlaying = Boolean(waveSessionActive && Spicetify?.Player?.isPlaying?.());
      const speed = (isPlaying ? 1.85 : 0.75) * dtSec * 60;

      ctx.fillStyle = "#121212";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      ctx.globalCompositeOperation = "screen";
      canvasBlobs.forEach((blob, idx) => {
        if (speed > 0) {
          blob.x += blob.vx * speed;
          blob.y += blob.vy * speed;
          if (blob.x < 0 || blob.x > canvas.width) blob.vx *= -1;
          if (blob.y < 0 || blob.y > canvas.height) blob.vy *= -1;
        }

        const color = palette[idx % palette.length];
        const grad = ctx.createRadialGradient(
          blob.x,
          blob.y,
          blob.r * 0.06,
          blob.x,
          blob.y,
          blob.r
        );
        grad.addColorStop(0, `${color}cc`);
        grad.addColorStop(0.55, `${color}44`);
        grad.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(blob.x, blob.y, blob.r, 0, Math.PI * 2);
        ctx.fill();
      });
      ctx.globalCompositeOperation = "source-over";
    };

    drawCanvasFrame(0);
    if (!shouldAnimateCanvas()) {
      return;
    }

    lastCanvasFrameTs = performance.now();
    const frame = (ts) => {
      if (!document.body.contains(canvas) || !shouldAnimateCanvas()) {
        animFrameId = 0;
        return;
      }
      const elapsed = ts - lastCanvasFrameTs;
      if (elapsed >= 45) {
        lastCanvasFrameTs = ts;
        const dtSec = Math.min(0.1, elapsed / 1000);
        drawCanvasFrame(dtSec);
      }
      animFrameId = requestAnimationFrame(frame);
    };

    animFrameId = requestAnimationFrame(frame);
  }
