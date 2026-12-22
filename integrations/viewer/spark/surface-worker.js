import { estimate } from './surface.js';

self.onmessage = ({ data }) => {
  const started = performance.now();
  const geometry = estimate(data);
  self.postMessage({ geometry, elapsed: performance.now() - started }, [geometry.buffer]);
};
