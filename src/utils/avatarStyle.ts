// Only the types, so the API types can name them without pulling in the
// renderer: `@devicai/ui/core` must not reach `blobatar`.

/**
 * The generated avatar an agent or an assistant falls back to when it has no
 * uploaded image.
 *
 * Derived from the entity's id, and the platform derives it the same way from
 * the same value — so an assistant embedded here wears the face its owner sees
 * in the console. `AvatarStyle` is only what has been pinned on top of that:
 * an absent field keeps following the id.
 */
export type AvatarShape =
  | 'round'
  | 'organic'
  | 'boxy'
  | 'nub'
  | 'cloud'
  | 'sun';

export type AvatarTone =
  | 'pastel'
  | 'neutral'
  | 'mid'
  | 'deep'
  | 'bright'
  | 'ink';

export interface AvatarStyle {
  shape?: AvatarShape;
  /** Hue in degrees, 0-359. */
  hue?: number;
  tone?: AvatarTone;
}
