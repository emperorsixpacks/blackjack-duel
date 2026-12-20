export interface Rules {
  /** Dealer draws on soft 17 (H17) when true; stands (S17) when false. */
  dealerHitsSoft17: boolean;
  /** Natural blackjack pays bet * num / den (floored to whole chips). */
  blackjackPayout: { num: number; den: number };
  doubleAfterSplit: boolean;
  /** Maximum hands a player may hold after splitting. */
  maxHands: number;
  // Split aces always receive exactly one card each and may not be re-split.
}

export const DEFAULT_RULES: Rules = {
  dealerHitsSoft17: false,
  blackjackPayout: { num: 3, den: 2 },
  doubleAfterSplit: true,
  maxHands: 4,
};
