<script lang="ts">
  import { onMount } from 'svelte';
  import CameraOverlay from './components/CameraOverlay.svelte';
  import CreateView from './components/CreateView.svelte';
  import DetailView from './components/DetailView.svelte';
  import HomeView from './components/HomeView.svelte';
  import Lightbox from './components/Lightbox.svelte';
  import LoginView from './components/LoginView.svelte';
  import ModalHost from './components/ModalHost.svelte';
  import OfflineView from './components/OfflineView.svelte';
  import PhotoCropper from './components/PhotoCropper.svelte';
  import ToastContainer from './components/ToastContainer.svelte';
  import Topbar from './components/Topbar.svelte';
  import { appState } from './state/app.svelte.ts';
  import { overlays } from './state/overlays.svelte.ts';

  const showOffline = $derived(appState.bootFailed);
  const showLogin = $derived(!appState.bootFailed && !appState.authenticated && appState.authRequired);
  const showApp = $derived(!appState.bootFailed && appState.authenticated);

  function onHashChange() {
    overlays.closeAllOverlays();
    appState.syncRouteFromHash();
  }

  function onOffline() {
    if (appState.bootFailed) {
      appState.showOfflineView();
    } else if (appState.authenticated) {
      appState.sseState = 'offline';
      appState.setNetworkBanner(true);
    }
  }

  function onOnline() {
    if (appState.bootFailed) {
      void appState.boot();
    } else if (appState.authenticated) {
      void appState.retryConnection();
    }
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'visible') {
      appState.ensureSseConnectedIfVisible();
    }
  }

  onMount(() => {
    void appState.boot();
    return () => {
      appState.closeSse();
    };
  });
</script>

<svelte:window onhashchange={onHashChange} onoffline={onOffline} ononline={onOnline} />
<svelte:document onvisibilitychange={onVisibilityChange} />

<ToastContainer />
<OfflineView visible={showOffline} />
<LoginView visible={showLogin} />

<div id="app-view" class={['app-shell', !showApp && 'hidden']}>
  <Topbar />
  <main id="main-content" class="main-content">
    {#if showApp && appState.config}
      {#if appState.route.name === 'new'}
        <CreateView />
      {:else if appState.route.name === 'detail'}
        <DetailView listingId={appState.route.id} />
      {:else}
        <HomeView />
      {/if}
    {/if}
  </main>
</div>

<ModalHost />
<Lightbox />
<CameraOverlay />
<PhotoCropper />
