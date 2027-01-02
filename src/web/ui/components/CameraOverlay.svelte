<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import {
    canRecordLiveVideo,
    canUseLiveCamera,
    computeCameraCrop,
    pickVideoRecorderMimeType,
  } from '../lib/camera.ts';
  import { formatDuration, isVideoFile } from '../lib/format.ts';
  import type { CameraAspect, CameraMode, CameraSessionConfig } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';
  import { overlays } from '../state/overlays.svelte.ts';
  import Icon from './Icon.svelte';

  interface CapturedShot {
    id: number;
    file: File;
    previewUrl: string;
    kind: 'photo' | 'video';
    durationSec?: number;
  }

  interface StatusInfo {
    title: string;
    message: string;
    showFallbacks?: boolean;
    showRetry?: boolean;
  }

  const config = $derived(overlays.camera);

  let videoEl: HTMLVideoElement | null = null;
  let trayEl: HTMLDivElement | null = null;

  let activeSession: CameraSessionConfig | null = null;
  let sessionId = 0;
  let stream: MediaStream | null = null;
  let streamHasAudio = false;
  let streamAttemptId = 0;
  let detachVideoReadyListeners: (() => void) | null = null;
  let facingMode: 'environment' | 'user' = 'environment';
  let wasLiveBeforeHide = false;
  let pendingCapture: Promise<Blob | null> | null = null;
  let recorder: MediaRecorder | null = null;
  let recordChunks: Blob[] = [];
  let recordStartMs = 0;
  let recordTimer: ReturnType<typeof setInterval> | null = null;
  let pendingRecording: Promise<void> | null = null;
  let shotCounter = 0;
  let videoCounter = 0;
  let nextShotId = 0;
  let closed = true;

  let closing = $state(false);

  let mode = $state<CameraMode>('photo');
  let aspect = $state<CameraAspect>('portrait');
  let shots = $state<CapturedShot[]>([]);
  let liveActive = $state(false);
  let liveReady = $state(false);
  let capturing = $state(false);
  let recording = $state(false);
  let recTimeText = $state('0:00');
  let torchOn = $state(false);
  let torchSupported = $state(false);
  let hasMultipleCameras = $state(false);
  let flashActive = $state(false);
  let statusInfo = $state<StatusInfo | null>(null);
  let previewIndex = $state<number | null>(null);

  const allowVideo = $derived(Boolean(config?.allowVideo));
  const maxPhotos = $derived(config?.maxPhotos ?? appState.maxPhotosLimit());
  const maxVideos = $derived(config?.maxVideos ?? appState.maxVideosLimit());
  const existingCount = $derived(config?.existingCount ?? 0);
  const existingVideoCount = $derived(config?.existingVideoCount ?? 0);
  const photoShotsCount = $derived(shots.filter((s) => s.kind === 'photo').length);
  const videoShotsCount = $derived(shots.filter((s) => s.kind === 'video').length);
  const remainingSlots = $derived(Math.max(0, maxPhotos - existingCount - photoShotsCount));
  const remainingVideoSlots = $derived(Math.max(0, maxVideos - existingVideoCount - videoShotsCount));
  const isVideoMode = $derived(allowVideo && mode === 'video');
  const isSquare = $derived(!isVideoMode && aspect === 'square');
  const previewShot = $derived(previewIndex !== null ? shots[previewIndex] ?? null : null);

  const counterText = $derived.by(() => {
    if (isVideoMode) {
      const totalV = existingVideoCount + videoShotsCount;
      return videoShotsCount > 0
        ? `${videoShotsCount} video${videoShotsCount === 1 ? '' : 's'} · ${totalV}/${maxVideos}`
        : `${totalV}/${maxVideos} videos`;
    }
    const totalNow = existingCount + photoShotsCount;
    return photoShotsCount > 0
      ? `${photoShotsCount} taken · ${totalNow}/${maxPhotos}`
      : `${totalNow}/${maxPhotos} photos`;
  });

  const shutterDisabled = $derived(
    !liveReady ||
      (!recording &&
        (isVideoMode ? remainingVideoSlots <= 0 || !canRecordLiveVideo() : remainingSlots <= 0)),
  );

  function addCapturedFiles(
    fileList: FileList | File[] | null,
    forcedKind: 'photo' | 'video' | null = null,
    durationSec?: number,
  ) {
    let added = 0;
    for (const file of Array.from(fileList ?? [])) {
      const kind = forcedKind || (isVideoFile(file) ? 'video' : 'photo');
      if (kind === 'video') {
        if (!allowVideo) continue;
        if (remainingVideoSlots <= 0) {
          overlays.showToast(`Maximum ${maxVideos} videos reached.`, 'error');
          break;
        }
      } else if (remainingSlots <= 0) {
        overlays.showToast(`Maximum ${maxPhotos} photos reached.`, 'error');
        break;
      }
      shots.push({
        id: ++nextShotId,
        file,
        previewUrl: URL.createObjectURL(file),
        kind,
        durationSec,
      });
      added += 1;
    }
    if (added > 0) {
      requestAnimationFrame(() => {
        if (trayEl) trayEl.scrollLeft = trayEl.scrollWidth;
      });
    }
  }

  function removeShot(idx: number) {
    const [removed] = shots.splice(idx, 1);
    if (removed) URL.revokeObjectURL(removed.previewUrl);
    previewIndex = null;
  }

  function stopStream() {
    streamAttemptId += 1;
    detachVideoReadyListeners?.();
    detachVideoReadyListeners = null;
    if (recordTimer) {
      clearInterval(recordTimer);
      recordTimer = null;
    }
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // ignore
      }
    }
    recording = false;
    recorder = null;
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
    }
    if (videoEl) videoEl.srcObject = null;
    streamHasAudio = false;
    liveReady = false;
    torchOn = false;
    torchSupported = false;
  }

  async function toggleTorch() {
    const track = stream?.getVideoTracks?.()[0];
    if (!track || !torchSupported) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next } as MediaTrackConstraintSet] });
      torchOn = next;
    } catch {
      torchSupported = false;
    }
  }

  async function requestStreamWithFallback(wantAudio: boolean): Promise<{ stream: MediaStream; hasAudio: boolean }> {
    const videoAttempts: (MediaTrackConstraints | boolean)[] = [
      {
        facingMode: { ideal: facingMode },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
      { facingMode },
      true,
    ];
    const audioAttempts = wantAudio ? [true, false] : [false];
    let lastError: unknown = null;
    for (const audio of audioAttempts) {
      for (const videoConstraint of videoAttempts) {
        try {
          const mediaStream = await navigator.mediaDevices.getUserMedia({
            video: videoConstraint,
            audio,
          });
          return { stream: mediaStream, hasAudio: audio && mediaStream.getAudioTracks().length > 0 };
        } catch (error) {
          lastError = error;
          const name = error instanceof Error ? error.name : '';
          if (!audio && (name === 'NotAllowedError' || name === 'SecurityError' || name === 'NotFoundError')) {
            throw error;
          }
          if (audio && (name === 'NotAllowedError' || name === 'NotFoundError')) {
            break;
          }
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Could not access camera.');
  }

  async function startStream() {
    if (closed) return;
    const sid = sessionId;
    stopStream();
    const attemptId = ++streamAttemptId;
    liveActive = false;

    if (!canUseLiveCamera()) {
      statusInfo = {
        title: 'Live Camera Needs HTTPS',
        message:
          'Browsers only allow the continuous live camera over HTTPS (such as a Cloudflare Tunnel or Tailscale HTTPS) or localhost. You can still use your device camera or pick from your library below.',
        showFallbacks: true,
        showRetry: false,
      };
      return;
    }

    if (mode === 'video' && !canRecordLiveVideo()) {
      statusInfo = {
        title: 'Live Video Recording Unavailable',
        message:
          'This browser does not support in-app video recording. Use your device camera or choose a video from your library below.',
        showFallbacks: true,
        showRetry: false,
      };
      return;
    }

    statusInfo = {
      title: 'Starting camera…',
      message:
        mode === 'video'
          ? 'Point at your item and tap the red button to start recording.'
          : 'Point at your item and tap the shutter as many times as you need.',
    };

    try {
      const result = await requestStreamWithFallback(mode === 'video');
      if (closed || sid !== sessionId || attemptId !== streamAttemptId) {
        for (const track of result.stream.getTracks()) track.stop();
        return;
      }
      stream = result.stream;
      streamHasAudio = result.hasAudio;
      liveActive = true;
      if (videoEl) videoEl.srcObject = result.stream;

      const track = result.stream.getVideoTracks()[0];
      const caps =
        track && typeof track.getCapabilities === 'function'
          ? (track.getCapabilities() as { torch?: boolean })
          : null;
      torchSupported = Boolean(caps && caps.torch);

      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        if (closed || sid !== sessionId || attemptId !== streamAttemptId) return;
        hasMultipleCameras = devices.filter((d) => d.kind === 'videoinput').length > 1;
      } catch {
        // ignore
      }

      const v = videoEl;
      if (!v) return;
      const detach = () => {
        v.removeEventListener('loadedmetadata', markReady);
        v.removeEventListener('playing', markReady);
        v.removeEventListener('resize', markReady);
        if (detachVideoReadyListeners === detach) detachVideoReadyListeners = null;
      };
      const markReady = () => {
        if (closed || sid !== sessionId || attemptId !== streamAttemptId || !stream || !videoEl) {
          detach();
          return;
        }
        if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
          liveReady = true;
          statusInfo = null;
          detach();
        }
      };
      detachVideoReadyListeners = detach;
      v.addEventListener('loadedmetadata', markReady);
      v.addEventListener('playing', markReady);
      v.addEventListener('resize', markReady);
      await v.play().catch(() => {});
      if (closed || sid !== sessionId || attemptId !== streamAttemptId) {
        detach();
        return;
      }
      markReady();
    } catch (error) {
      if (closed || sid !== sessionId || attemptId !== streamAttemptId) return;
      stopStream();
      liveActive = false;
      const name = error instanceof Error ? error.name : '';
      let title = 'Camera Unavailable';
      let message = error instanceof Error ? error.message : 'Could not open the live camera.';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        title = 'Camera Permission Needed';
        message = 'Allow camera access in your browser settings, or use your device camera below.';
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        title = 'No Camera Found';
        message = 'No camera was detected on this device. Choose from your library instead.';
      }
      statusInfo = { title, message, showFallbacks: true, showRetry: true };
    }
  }

  async function setMode(nextMode: CameraMode) {
    if (!allowVideo || recording) return;
    const normalized: CameraMode = nextMode === 'video' ? 'video' : 'photo';
    if (mode === normalized) return;
    if (normalized === 'video' && !canRecordLiveVideo()) {
      statusInfo = {
        title: 'Live Video Recording Unavailable',
        message:
          'This browser does not support in-app video recording. Use your device camera or choose a video from your library below.',
        showFallbacks: true,
        showRetry: false,
      };
      mode = normalized;
      return;
    }
    mode = normalized;
    if (normalized === 'video' && liveActive && !streamHasAudio) {
      await startStream();
    }
  }

  function setAspect(nextAspect: CameraAspect) {
    const normalized: CameraAspect = nextAspect === 'square' ? 'square' : 'portrait';
    aspect = normalized;
    appState.setCameraAspect(normalized);
  }

  function startRecording() {
    if (closed || !liveReady || recording || !stream) return;
    if (!canRecordLiveVideo()) {
      overlays.showToast('Live video recording is not supported in this browser.', 'error');
      return;
    }
    if (remainingVideoSlots <= 0) {
      overlays.showToast(`Maximum ${maxVideos} videos reached.`, 'error');
      return;
    }
    const mimeType = pickVideoRecorderMimeType();
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    } catch {
      try {
        rec = new MediaRecorder(stream);
      } catch (error) {
        overlays.showToast(
          `Could not start video recording: ${error instanceof Error ? error.message : 'unsupported format'}`,
          'error',
        );
        return;
      }
    }

    const sid = sessionId;
    recordChunks = [];
    recorder = rec;
    recording = true;
    recordStartMs = Date.now();
    recTimeText = '0:00';
    recordTimer = setInterval(() => {
      if (sid !== sessionId) return;
      recTimeText = formatDuration((Date.now() - recordStartMs) / 1000);
    }, 250);

    let resolvePending: () => void;
    pendingRecording = new Promise<void>((resolve) => {
      resolvePending = resolve;
    });

    rec.ondataavailable = (event) => {
      if (sid !== sessionId) return;
      if (event.data && event.data.size > 0) recordChunks.push(event.data);
    };
    rec.onerror = () => {
      if (sid !== sessionId) return;
      overlays.showToast('Video recording failed. Try again.', 'error');
    };
    rec.onstop = () => {
      if (sid !== sessionId) {
        resolvePending!();
        return;
      }
      if (recordTimer) {
        clearInterval(recordTimer);
        recordTimer = null;
      }
      const durationSec = Math.max(1, Math.round((Date.now() - recordStartMs) / 1000));
      const chunks = recordChunks;
      recordChunks = [];
      recording = false;
      recorder = null;
      if (!closed && chunks.length > 0) {
        const rawType = (rec.mimeType || mimeType || 'video/mp4').split(';')[0]?.trim().toLowerCase() || 'video/mp4';
        const ext = rawType === 'video/webm' ? 'webm' : rawType === 'video/quicktime' ? 'mov' : 'mp4';
        const blob = new Blob(chunks, { type: rawType });
        if (blob.size > 0) {
          videoCounter += 1;
          const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
          const filename = `video-${stamp}-${String(videoCounter).padStart(2, '0')}.${ext}`;
          const file = new File([blob], filename, { type: rawType, lastModified: Date.now() });
          addCapturedFiles([file], 'video', durationSec);
        }
      }
      pendingRecording = null;
      resolvePending!();
    };

    try {
      navigator.vibrate?.(20);
    } catch {
      // ignore
    }
    rec.start(500);
  }

  function stopRecording() {
    if (!recording || !recorder) return;
    if (recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // ignore
      }
    }
  }

  async function captureShot() {
    if (closed || !liveReady || capturing || !videoEl) return;
    if (remainingSlots <= 0) {
      overlays.showToast(`Maximum ${maxPhotos} photos reached.`, 'error');
      return;
    }
    const width = videoEl.videoWidth;
    const height = videoEl.videoHeight;
    if (!width || !height) return;

    const sid = sessionId;
    capturing = true;
    flashActive = true;
    requestAnimationFrame(() => {
      setTimeout(() => {
        if (sid === sessionId) flashActive = false;
      }, 40);
    });
    try {
      navigator.vibrate?.(15);
    } catch {
      // ignore
    }

    const crop = computeCameraCrop(width, height, aspect);
    const canvas = document.createElement('canvas');
    canvas.width = crop.width;
    canvas.height = crop.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      capturing = false;
      return;
    }
    ctx.drawImage(videoEl, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, crop.width, crop.height);

    const captureWork = new Promise<Blob | null>((resolve) => {
      canvas.toBlob((blob) => resolve(blob), 'image/jpeg', 0.92);
    });
    pendingCapture = captureWork;

    try {
      const blob = await captureWork;
      if (closed || sid !== sessionId) return;
      if (!blob) {
        overlays.showToast('Could not capture photo. Try again.', 'error');
        return;
      }
      shotCounter += 1;
      const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
      const filename = `camera-${stamp}-${String(shotCounter).padStart(2, '0')}.jpg`;
      const file = new File([blob], filename, { type: 'image/jpeg', lastModified: Date.now() });
      addCapturedFiles([file], 'photo');
    } finally {
      if (sid === sessionId) {
        pendingCapture = null;
        capturing = false;
      }
    }
  }

  async function close(commit: boolean, force = false) {
    if (closed || closing) return;
    closing = true;
    const sid = sessionId;
    if (recording) {
      stopRecording();
      if (pendingRecording) await pendingRecording;
    }
    if (closed || sid !== sessionId) return;
    if (!commit && !force && shots.length > 0) {
      const n = shots.length;
      if (!window.confirm(`Discard ${n} item${n === 1 ? '' : 's'} captured?`)) {
        if (sid === sessionId) closing = false;
        return;
      }
      if (closed || sid !== sessionId) return;
    }
    if (commit && pendingCapture) await pendingCapture;
    if (closed || sid !== sessionId) return;

    const files = commit ? shots.map((s) => s.file) : [];
    const callback = activeSession?.onDone;
    cleanupSession();
    overlays.closeMultiShotCamera();

    if (commit && files.length > 0 && callback) {
      callback(files);
    }
  }

  function handleShutterClick() {
    if (isVideoMode) {
      if (recording) stopRecording();
      else startRecording();
    } else {
      void captureShot();
    }
  }

  function cleanupSession() {
    sessionId += 1;
    for (const shot of shots) URL.revokeObjectURL(shot.previewUrl);
    shots = [];
    previewIndex = null;
    closed = true;
    closing = false;
    activeSession = null;
    wasLiveBeforeHide = false;
    recordChunks = [];
    pendingCapture = null;
    pendingRecording = null;
    liveActive = false;
    statusInfo = null;
    hasMultipleCameras = false;
    capturing = false;
    flashActive = false;
    recTimeText = '0:00';
    stopStream();
    document.body.classList.remove('camera-open');
  }

  function startSession(nextConfig: CameraSessionConfig) {
    if (activeSession) cleanupSession();
    const startMode: CameraMode =
      nextConfig.allowVideo && nextConfig.initialMode === 'video' ? 'video' : 'photo';
    const maxP = nextConfig.maxPhotos ?? appState.maxPhotosLimit();
    const maxV = nextConfig.maxVideos ?? appState.maxVideosLimit();
    const existP = nextConfig.existingCount ?? 0;
    const existV = nextConfig.existingVideoCount ?? 0;
    if (startMode === 'photo' && existP >= maxP && (!nextConfig.allowVideo || existV >= maxV)) {
      overlays.showToast(`Maximum ${maxP} photos already reached.`, 'error');
      overlays.closeMultiShotCamera();
      return;
    }
    if (startMode === 'video' && existV >= maxV) {
      overlays.showToast(`Maximum ${maxV} videos already reached.`, 'error');
      overlays.closeMultiShotCamera();
      return;
    }

    sessionId += 1;
    activeSession = nextConfig;
    closed = false;
    closing = false;
    facingMode = 'environment';
    shotCounter = 0;
    videoCounter = 0;
    shots = [];
    previewIndex = null;
    mode = startMode;
    aspect = appState.cameraAspect;
    document.body.classList.add('camera-open');
    void startStream();
  }

  function handleDocumentKeydown(event: KeyboardEvent) {
    if (closed) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (previewIndex !== null) previewIndex = null;
      else void close(false, false);
    } else if (event.code === 'Space' && previewIndex === null && liveReady) {
      event.preventDefault();
      handleShutterClick();
    }
  }

  function handleVisibilityChange() {
    if (closed) return;
    if (document.visibilityState === 'hidden') {
      wasLiveBeforeHide = liveActive;
      stopStream();
    } else if (document.visibilityState === 'visible' && wasLiveBeforeHide) {
      wasLiveBeforeHide = false;
      void startStream();
    }
  }

  $effect(() => {
    const nextConfig = config;
    if (!nextConfig) {
      if (activeSession) untrack(() => cleanupSession());
      return;
    }
    if (nextConfig === activeSession) return;
    untrack(() => startSession(nextConfig));
  });

  onMount(() => {
    return () => {
      if (activeSession) cleanupSession();
    };
  });
</script>

<svelte:document onkeydown={handleDocumentKeydown} onvisibilitychange={handleVisibilityChange} />

<div
  id="camera-overlay"
  class={['camera-overlay', !config && 'hidden']}
  role="dialog"
  aria-modal="true"
  aria-label="Take multiple photos"
>
  <div class={['camera-stage', isSquare && 'square']}>
    <div class="camera-frame">
      <!-- svelte-ignore a11y_media_has_caption -->
      <video bind:this={videoEl} class="camera-video" autoplay muted playsinline></video>
      <div class={['camera-flash', flashActive && 'active']}></div>
    </div>

    {#if statusInfo}
      <div class="camera-status">
        <h3>{statusInfo.title}</h3>
        <p>{statusInfo.message}</p>
        {#if statusInfo.showFallbacks || statusInfo.showRetry}
          <div class="camera-status-actions">
            {#if statusInfo.showFallbacks}
              {#if allowVideo}
                <label class="btn btn-primary btn-block file-btn">
                  <input
                    type="file"
                    accept="video/*"
                    capture="environment"
                    onchange={(event) => {
                      const input = event.currentTarget as HTMLInputElement;
                      addCapturedFiles(input.files, 'video');
                      input.value = '';
                    }}
                  />
                  <span>{videoShotsCount > 0 ? 'Record Another Video' : 'Record Video'}</span>
                </label>
                <label class="btn btn-secondary btn-block file-btn">
                  <input
                    type="file"
                    accept="image/*"
                    capture="environment"
                    onchange={(event) => {
                      const input = event.currentTarget as HTMLInputElement;
                      addCapturedFiles(input.files, 'photo');
                      input.value = '';
                    }}
                  />
                  <span>{photoShotsCount > 0 ? 'Take Another Photo' : 'Open Device Camera'}</span>
                </label>
                <label class="btn btn-secondary btn-block file-btn">
                  <input
                    type="file"
                    accept="image/*,video/*"
                    multiple
                    onchange={(event) => {
                      const input = event.currentTarget as HTMLInputElement;
                      addCapturedFiles(input.files);
                      input.value = '';
                    }}
                  />
                  <span>Choose from Library</span>
                </label>
              {:else}
                <label class="btn btn-primary btn-block file-btn">
                  <input
                    type="file"
                    accept="image/*"
                    capture="environment"
                    onchange={(event) => {
                      const input = event.currentTarget as HTMLInputElement;
                      addCapturedFiles(input.files, 'photo');
                      input.value = '';
                    }}
                  />
                  <span>{photoShotsCount > 0 ? 'Take Another Photo' : 'Open Device Camera'}</span>
                </label>
                <label class="btn btn-secondary btn-block file-btn">
                  <input
                    type="file"
                    accept="image/*"
                    multiple
                    onchange={(event) => {
                      const input = event.currentTarget as HTMLInputElement;
                      addCapturedFiles(input.files);
                      input.value = '';
                    }}
                  />
                  <span>Choose from Photo Library</span>
                </label>
              {/if}
            {/if}
            {#if statusInfo.showRetry}
              <button
                type="button"
                class="btn btn-ghost btn-block"
                style="color:#e2e8f0"
                onclick={() => void startStream()}
              >Retry Live Camera</button>
            {/if}
          </div>
        {/if}
      </div>
    {/if}

    <div class="camera-topbar">
      <div class="camera-topbar-group">
        <span class="camera-counter">{counterText}</span>
        <span class={['camera-rec-badge', !recording && 'hidden']}>
          <span class="camera-rec-dot"></span>
          <span>{recTimeText}</span>
        </span>
      </div>
      <div class="camera-topbar-group">
        <button
          type="button"
          class={['camera-pill-btn', (!liveActive || !torchSupported) && 'hidden', torchOn && 'active']}
          aria-label="Toggle flash"
          onclick={() => void toggleTorch()}
        >
          <Icon kind="flash" size={16} />
          <span>Flash</span>
        </button>
        <button
          type="button"
          class={['camera-pill-btn', (!liveActive || !hasMultipleCameras || recording) && 'hidden']}
          aria-label="Switch camera"
          onclick={() => {
            if (recording) return;
            facingMode = facingMode === 'environment' ? 'user' : 'environment';
            void startStream();
          }}
        >
          <Icon kind="flip" size={16} />
          <span>Flip</span>
        </button>
      </div>
    </div>

    <div class={['camera-shot-preview', !previewShot && 'hidden']}>
      {#if previewShot && previewIndex !== null}
        {#if previewShot.kind === 'video'}
          <!-- svelte-ignore a11y_media_has_caption, a11y_autoplay -->
          <video src={previewShot.previewUrl} controls playsinline autoplay></video>
        {:else}
          <img src={previewShot.previewUrl} alt={`Photo ${previewIndex + 1}`} />
        {/if}
        <div class="camera-shot-preview-bar">
          <button
            type="button"
            class="btn btn-danger"
            style="flex:1"
            onclick={() => removeShot(previewIndex!)}
          >{previewShot.kind === 'video' ? 'Delete Video' : 'Delete Photo'}</button>
          <button
            type="button"
            class="btn btn-primary"
            style="flex:1"
            onclick={() => (previewIndex = null)}
          >Keep</button>
        </div>
      {/if}
    </div>
  </div>

  <div class="camera-bottom">
    <div bind:this={trayEl} class="camera-tray">
      {#if shots.length === 0}
        <div class="camera-tray-hint">
          {liveActive
            ? isVideoMode
              ? 'Tap the red button to record a video clip'
              : 'Tap the shutter to snap multiple photos in a row'
            : allowVideo
              ? 'Captured photos and videos will appear here'
              : 'Captured photos will appear here'}
        </div>
      {:else}
        {#each shots as shot, index (shot.id)}
          {const badgeText = $derived(
            shot.kind === 'video'
              ? `▶ ${shot.durationSec ? formatDuration(shot.durationSec) : 'VID'}`
              : String(index + 1))}
          <div class={['camera-thumb', shot.kind === 'video' && 'camera-thumb-video']}>
            {#if shot.kind === 'video'}
              <!-- svelte-ignore a11y_media_has_caption -->
              <video
                src={shot.previewUrl}
                muted
                playsinline
                preload="metadata"
                onclick={() => (previewIndex = index)}
              ></video>
            {:else}
              <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
              <img
                src={shot.previewUrl}
                alt={`Shot ${index + 1}`}
                onclick={() => (previewIndex = index)}
              />
            {/if}
            <span class="camera-thumb-num">{badgeText}</span>
            <button
              type="button"
              class="camera-thumb-del"
              aria-label={`Remove ${shot.kind} ${index + 1}`}
              onclick={(event) => {
                event.stopPropagation();
                removeShot(index);
              }}
            >×</button>
          </div>
        {/each}
      {/if}
    </div>

    <div class={['camera-aspect-bar', !liveActive && 'hidden']}>
      {#if allowVideo}
        <div class="camera-aspect-toggle" role="radiogroup" aria-label="Capture mode">
          <button
            type="button"
            role="radio"
            class={['camera-aspect-btn', !isVideoMode && 'active']}
            aria-checked={!isVideoMode ? 'true' : 'false'}
            disabled={recording}
            onclick={() => void setMode('photo')}
          >
            <Icon kind="camera" class="camera-aspect-icon" size={14} />
            <span>Photo</span>
          </button>
          <button
            type="button"
            role="radio"
            class={['camera-aspect-btn', isVideoMode && 'active']}
            aria-checked={isVideoMode ? 'true' : 'false'}
            disabled={recording}
            onclick={() => void setMode('video')}
          >
            <Icon kind="video" class="camera-aspect-icon" size={14} />
            <span>Video</span>
          </button>
        </div>
      {/if}

      <div class={['camera-aspect-toggle', isVideoMode && 'hidden']} role="radiogroup" aria-label="Photo shape">
        <button
          type="button"
          role="radio"
          class={['camera-aspect-btn', !isSquare && 'active']}
          aria-checked={!isSquare ? 'true' : 'false'}
          title="Rectangular portrait"
          onclick={() => setAspect('portrait')}
        >
          <Icon kind="aspect-portrait" class="camera-aspect-icon" size={14} />
          <span>Portrait</span>
        </button>
        <button
          type="button"
          role="radio"
          class={['camera-aspect-btn', isSquare && 'active']}
          aria-checked={isSquare ? 'true' : 'false'}
          title="Square (1:1)"
          onclick={() => setAspect('square')}
        >
          <Icon kind="aspect-square" class="camera-aspect-icon" size={14} />
          <span>Square</span>
        </button>
      </div>
    </div>

    <div class="camera-controls">
      <div class="camera-controls-left">
        <button type="button" class="camera-cancel-btn" onclick={() => void close(false, false)}>
          Cancel
        </button>
      </div>
      <button
        type="button"
        class={['camera-shutter', !liveActive && 'hidden', isVideoMode && 'video', recording && 'recording']}
        aria-label={recording ? 'Stop recording' : isVideoMode ? 'Record video' : 'Take photo'}
        disabled={shutterDisabled}
        onclick={handleShutterClick}
      >
        <span class="camera-shutter-inner"></span>
      </button>
      <div class="camera-controls-right">
        <button
          type="button"
          class="camera-done-btn"
          disabled={shots.length === 0 || recording || closing}
          onclick={() => void close(true, true)}
        >{shots.length > 0 ? `Done (${shots.length})` : 'Done'}</button>
      </div>
    </div>
  </div>
</div>

<style>
  .camera-overlay {
    position: fixed;
    inset: 0;
    z-index: 65;
    background: #000000;
    color: #ffffff;
    display: flex;
    flex-direction: column;
    height: 100dvh;
    width: 100vw;
    overflow: hidden;
    user-select: none;
    -webkit-user-select: none;
  }

  .camera-stage {
    position: relative;
    flex: 1 1 0%;
    width: 100%;
    min-height: 0;
    background: #000000;
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .camera-frame {
    position: relative;
    z-index: 1;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #000000;
  }

  .camera-stage.square .camera-frame {
    width: min(100%, 100vw);
    aspect-ratio: 1 / 1;
    height: auto;
    max-width: 100%;
    max-height: 100%;
  }

  @supports (width: 100cqmin) {
    .camera-stage {
      container-type: size;
    }

    .camera-frame {
      width: 100cqw;
      height: 100cqh;
      transition: width 0.16s ease, height 0.16s ease;
    }

    .camera-stage.square .camera-frame {
      width: 100cqmin;
      height: 100cqmin;
      aspect-ratio: auto;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .camera-frame {
      transition: none;
    }
  }

  .camera-stage.square .camera-frame::after {
    content: '';
    position: absolute;
    inset: 0;
    border: 1px solid rgba(255, 255, 255, 0.35);
    pointer-events: none;
    z-index: 3;
  }

  .camera-video {
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: center;
    display: block;
    background: #000000;
  }

  .camera-flash {
    position: absolute;
    inset: 0;
    background: #ffffff;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.16s ease-out;
    z-index: 4;
  }

  .camera-flash.active {
    opacity: 0.85;
    transition: none;
  }

  .camera-topbar {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    z-index: 6;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: calc(12px + env(safe-area-inset-top)) 14px 12px;
    background: linear-gradient(to bottom, rgba(0, 0, 0, 0.72), rgba(0, 0, 0, 0));
  }

  .camera-topbar-group {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .camera-pill-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 40px;
    min-width: 40px;
    padding: 0 12px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.22);
    background: rgba(15, 23, 42, 0.65);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    color: #ffffff;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }

  .camera-pill-btn:active {
    transform: scale(0.96);
  }

  .camera-pill-btn.active {
    background: var(--warn);
    border-color: var(--warn);
    color: #0f172a;
  }

  .camera-counter {
    display: inline-flex;
    align-items: center;
    min-height: 32px;
    padding: 0 11px;
    border-radius: 999px;
    background: rgba(15, 23, 42, 0.68);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    color: #f8fafc;
    font-size: 12px;
    font-weight: 700;
  }

  .camera-status {
    position: absolute;
    inset: 0;
    z-index: 3;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 72px 24px 24px;
    text-align: center;
    background: #0b1120;
  }

  .camera-status h3 {
    margin: 0;
    font-size: 18px;
    color: #ffffff;
  }

  .camera-status p {
    margin: 0;
    max-width: 340px;
    font-size: 14px;
    color: #cbd5e1;
    line-height: 1.45;
  }

  .camera-status-actions {
    display: flex;
    flex-direction: column;
    gap: 10px;
    width: 100%;
    max-width: 280px;
    margin-top: 6px;
  }

  .camera-shot-preview {
    position: absolute;
    inset: 0;
    z-index: 8;
    background: rgba(0, 0, 0, 0.94);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: calc(16px + env(safe-area-inset-top)) 16px calc(16px + env(safe-area-inset-bottom));
    gap: 14px;
  }

  .camera-shot-preview img,
  .camera-shot-preview video {
    max-width: 100%;
    max-height: 70dvh;
    border-radius: 10px;
    object-fit: contain;
  }

  .camera-shot-preview-bar {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    width: 100%;
    max-width: 320px;
  }

  .camera-bottom {
    position: relative;
    z-index: 6;
    background: rgba(0, 0, 0, 0.88);
    border-top: 1px solid rgba(255, 255, 255, 0.12);
    padding-bottom: calc(14px + env(safe-area-inset-bottom));
    display: flex;
    flex-direction: column;
  }

  .camera-tray {
    display: flex;
    align-items: center;
    gap: 8px;
    overflow-x: auto;
    padding: 10px 14px 4px;
    min-height: 78px;
    scrollbar-width: none;
  }

  .camera-tray::-webkit-scrollbar {
    display: none;
  }

  .camera-tray-hint {
    width: 100%;
    text-align: center;
    font-size: 13px;
    color: #94a3b8;
  }

  .camera-thumb {
    position: relative;
    width: 62px;
    height: 62px;
    flex-shrink: 0;
    border-radius: 10px;
    overflow: hidden;
    border: 2px solid rgba(255, 255, 255, 0.25);
    background: #1e293b;
  }

  .camera-thumb img,
  .camera-thumb video {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    cursor: pointer;
  }

  .camera-thumb-num {
    position: absolute;
    bottom: 3px;
    left: 3px;
    padding: 1px 5px;
    border-radius: 999px;
    background: rgba(15, 23, 42, 0.8);
    color: #ffffff;
    font-size: 10px;
    font-weight: 700;
    pointer-events: none;
  }

  .camera-thumb-del {
    position: absolute;
    top: 2px;
    right: 2px;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    border: 0;
    background: rgba(220, 38, 38, 0.92);
    color: #ffffff;
    font-size: 14px;
    line-height: 1;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    padding: 0;
  }

  .camera-aspect-bar {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-wrap: wrap;
    gap: 8px;
    padding: 6px 16px 2px;
  }

  .camera-aspect-toggle {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 2px;
    padding: 3px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.12);
    border: 1px solid rgba(255, 255, 255, 0.16);
  }

  .camera-aspect-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 32px;
    padding: 0 12px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: rgba(255, 255, 255, 0.85);
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 0.12s ease, color 0.12s ease, transform 0.08s ease;
  }

  .camera-aspect-btn:active {
    transform: scale(0.97);
  }

  .camera-aspect-btn.active {
    background: #ffffff;
    color: #0f172a;
  }

  .camera-aspect-btn :global(.camera-aspect-icon) {
    width: 14px;
    height: 14px;
    flex-shrink: 0;
  }

  .camera-controls {
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    align-items: center;
    gap: 12px;
    padding: 10px 16px 4px;
  }

  .camera-controls-left {
    display: flex;
    justify-content: flex-start;
  }

  .camera-controls-right {
    display: flex;
    justify-content: flex-end;
  }

  .camera-shutter {
    width: 74px;
    height: 74px;
    border-radius: 50%;
    border: 4px solid #ffffff;
    background: transparent;
    padding: 5px;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: transform 0.08s ease, opacity 0.12s ease;
  }

  .camera-shutter-inner {
    width: 100%;
    height: 100%;
    border-radius: 50%;
    background: #ffffff;
    display: block;
    transition: transform 0.08s ease;
  }

  .camera-shutter:active:not(:disabled) .camera-shutter-inner {
    transform: scale(0.86);
  }

  .camera-shutter:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }

  .camera-shutter.video .camera-shutter-inner {
    background: #ef4444;
  }

  .camera-shutter.video.recording .camera-shutter-inner {
    width: 52%;
    height: 52%;
    border-radius: 8px;
    background: #ef4444;
  }

  .camera-rec-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(220, 38, 38, 0.9);
    color: #ffffff;
    font-size: 12px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }

  .camera-rec-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #ffffff;
    animation: camera-rec-pulse 1s ease-in-out infinite;
  }

  @keyframes camera-rec-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.25; }
  }

  .camera-done-btn {
    min-height: 44px;
    padding: 0 16px;
    border-radius: 999px;
    border: 0;
    background: var(--accent);
    color: #ffffff;
    font-size: 14px;
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
  }

  .camera-done-btn:disabled {
    background: rgba(255, 255, 255, 0.16);
    color: rgba(255, 255, 255, 0.45);
    cursor: not-allowed;
  }

  .camera-cancel-btn {
    min-height: 44px;
    padding: 0 12px;
    border-radius: 999px;
    border: 0;
    background: transparent;
    color: #e2e8f0;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
  }
</style>
