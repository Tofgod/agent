/** Preserve the descriptive part and extension when the available width changes. */
export function FileLabel({ name, sharedPrefix = false }: { name: string; sharedPrefix?: boolean }) {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const boundary = stem.search(/[_\s·-]/u);
  const letters = Array.from(stem);
  const prefix = boundary > 0 && boundary < stem.length - 1 ? stem.slice(0, boundary + 1)
    : letters.length > 8 ? letters.slice(0, Math.floor(letters.length / 2)).join("") : "";
  return <span className="file-label" data-shared-prefix={sharedPrefix || undefined}>
    {prefix && <span className="file-label-prefix">{prefix}</span>}
    <span className="file-label-stem">{stem.slice(prefix.length)}</span>
    {dot > 0 && <span className="file-label-extension">{name.slice(dot)}</span>}
  </span>;
}
