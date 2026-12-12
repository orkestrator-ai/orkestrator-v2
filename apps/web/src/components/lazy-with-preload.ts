import { lazy, type ComponentType, type LazyExoticComponent } from "react";

// `React.lazy`'s own bound: any component, whatever its props.
type AnyComponent = ComponentType<any>;

/** A `React.lazy` component whose code can be fetched before its first render. */
export type PreloadableLazy<T extends AnyComponent> = LazyExoticComponent<T> & {
  /** Fetches the component's code; resolves once a first render would not suspend. */
  preload: () => Promise<T>;
  isLoading: () => boolean;
  /** Whether the component's code has arrived. */
  isLoaded: () => boolean;
};

/**
 * `React.lazy` with a `preload()`. Once the code has arrived (through
 * `preload` or an earlier render), a first render of the component no longer
 * suspends: the factory then hands React a thenable that has already settled,
 * which its lazy initializer reads in the same call. Without that, every
 * first mount of a `React.lazy` component suspends for at least a microtask,
 * however long ago its chunk loaded.
 *
 * A failed standalone preload can be attempted again. If a render has already
 * observed the rejection, React caches it on the component type. The loading
 * boundary's Reload application action creates a fresh type and fetches the
 * current chunks.
 */
export function lazyWithPreload<T extends AnyComponent>(
  load: () => Promise<T>,
): PreloadableLazy<T> {
  let loaded: T | undefined;
  let pending: Promise<T> | undefined;
  const preload = () => {
    if (loaded) return Promise.resolve(loaded);
    pending ??= load().then(
      (component) => {
        pending = undefined;
        return (loaded = component);
      },
      (error: unknown) => {
        pending = undefined;
        throw error;
      },
    );
    return pending;
  };
  const component = lazy(() => {
    if (loaded) {
      const module = { default: loaded };
      // A thenable on purpose: React's lazy initializer calls `then` and reads
      // the result in the same call, which a (always asynchronous) promise
      // cannot satisfy. Nothing awaits this object.
      // oxlint-disable-next-line unicorn/no-thenable
      const settled = { then: (resolve: (value: typeof module) => void) => resolve(module) };
      return settled as unknown as Promise<typeof module>;
    }
    return preload().then((ready) => ({ default: ready }));
  });
  return Object.assign(component, {
    preload,
    isLoading: () => pending !== undefined,
    isLoaded: () => loaded !== undefined,
  });
}
