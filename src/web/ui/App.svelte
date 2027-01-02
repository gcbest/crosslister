<script lang="ts">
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

  $effect(() => {
    void appState.boot();

    const onHashChange = () => {
      overlays.closeAllOverlays();
      appState.syncRouteFromHash();
    };

    const onOffline = () => {
      if (appState.bootFailed) {
        appState.showOfflineView();
      } else if (appState.authenticated) {
        appState.sseState = 'offline';
        appState.setNetworkBanner(true);
      }
    };

    const onOnline = () => {
      if (appState.bootFailed) {
        void appState.boot();
      } else if (appState.authenticated) {
        void appState.retryConnection();
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        appState.ensureSseConnectedIfVisible();
      }
    };

    window.addEventListener('hashchange', onHashChange);
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.removeEventListener('hashchange', onHashChange);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      appState.closeSse();
    };
  });
</script>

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
