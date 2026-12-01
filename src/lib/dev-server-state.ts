/**
 * What a dev server restart in the same process (`pp-dev`) changes in this process as it sets up,
 * before it can still fail: the users and the login on the main host (dropped for another MI
 * instance), the environment the proxy cache is of, and the page login (reset with it). A restart
 * that fails while the running server stays puts them back, so that server keeps its own (PP-4840).
 */
import { saveUsersState, restoreUsersState } from './user-store.js';
import { getMiEnvironment, restoreMiEnvironment } from './proxy-cache.middleware.js';
import { authProvider } from './auth.provider.js';

/**
 * Takes the state as it is; the function returned puts back what changed since (the proxy cache's
 * environment with the page login, and see {@link restoreUsersState}).
 */
export function saveDevServerState(): () => void {
  const users = saveUsersState();
  const environment = getMiEnvironment();
  const pageLogin = authProvider.getState();

  return () => {
    // Only when the failed setup was for another environment, which reset the page login: one for
    // the same environment left it, and what the running server's page loads set since stays.
    const environmentChanged = getMiEnvironment() !== environment;

    restoreMiEnvironment(environment);

    if (environmentChanged) {
      authProvider.restore(pageLogin);
    }

    restoreUsersState(users);
  };
}
