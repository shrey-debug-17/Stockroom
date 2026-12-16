import { monogram } from "../../../shared/supplier";

/**
 * A company's logo on a white plate, or its initials when there is no logo yet. The plate
 * keeps logos of any shape and colour looking like they belong together.
 */
export function Nameplate({ name, logo, supplierKey, size = "small" }: { name: string; logo: string | null; supplierKey: string; size?: "small" | "large" }) {
  return (
    <span className={`plate plate-${size}`} style={{ viewTransitionName: `plate-${supplierKey}` }} aria-hidden="true">
      {logo ? <img src={logo} alt="" loading="lazy" /> : <span className="plate-initials">{monogram(name)}</span>}
    </span>
  );
}
