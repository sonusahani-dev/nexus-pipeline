// Tiny logger used by every demo service. Lines go through console so the capture harness records them as stdout/stderr.
export function logger(service) {
  return {
    info: (m) => console.log(`[${service}] INFO ${m}`),
    warn: (m) => console.warn(`[${service}] WARN ${m}`),
    error: (m) => console.error(`[${service}] ERROR ${m}`),
  };
}
