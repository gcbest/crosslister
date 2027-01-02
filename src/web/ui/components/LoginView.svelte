<script lang="ts">
  import { appState } from '../state/app.svelte.ts';

  interface Props {
    visible: boolean;
  }

  let { visible }: Props = $props();

  let password = $state('');
  let errorText = $state('');
  let submitting = $state(false);
  let inputEl = $state<HTMLInputElement | null>(null);

  $effect(() => {
    if (visible && inputEl) {
      inputEl.focus();
    }
  });

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (submitting) return;
    errorText = '';
    submitting = true;
    try {
      await appState.login(password);
      password = '';
    } catch (error) {
      errorText = error instanceof Error ? error.message : 'Sign in failed.';
    } finally {
      submitting = false;
    }
  }
</script>

<main id="login-view" class={['login-view', !visible && 'hidden']}>
  <section class="login-card">
    <img src="/icon.svg" alt="Crosslister" class="login-icon" width="56" height="56" />
    <h1>Crosslister</h1>
    <p class="muted">Sign in to manage your listings.</p>
    <form id="login-form" class="stack" onsubmit={handleSubmit}>
      <label class="field">
        <span>Password</span>
        <input
          id="login-password"
          bind:this={inputEl}
          bind:value={password}
          name="password"
          type="password"
          autocomplete="current-password"
          required
          placeholder="Enter password"
        />
      </label>
      <p id="login-error" class={['error-text', !errorText && 'hidden']} role="alert">{errorText}</p>
      <button id="login-submit" type="submit" class="btn btn-primary btn-block" disabled={submitting}>
        {submitting ? 'Signing in…' : 'Sign In'}
      </button>
    </form>
  </section>
</main>
