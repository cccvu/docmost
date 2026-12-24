import { VisuallyHidden } from "@mantine/core";
import type { BrandConfig } from "./brand-config";
import { useBrandConfig } from "./brand-hooks";

/** Whether the lockup renders its artwork (icon + wordmark) rather than falling back to the app name as text. */
export function lockupHasArtwork(brand: BrandConfig): boolean {
  return !!brand.assets.icon && !!brand.wordmarkSvg;
}

/**
 * The visually hidden text after the lockup in a home link, so the link is named by what it shows and then by its
 * destination. Artwork is named by the institution, so the suffix adds ", <app> home". Without artwork the lockup
 * is the app name itself, so " home" completes it ("Wiki home", never "Wiki, Wiki home").
 */
export function homeLinkSuffix(brand: BrandConfig): string {
  return lockupHasArtwork(brand) ? `, ${brand.name} home` : " home";
}

/** The home link's suffix for the lockup, from the live brand bundle. */
export function BrandHomeLinkSuffix() {
  return <VisuallyHidden>{homeLinkSuffix(useBrandConfig())}</VisuallyHidden>;
}
