import { randomInt } from 'node:crypto';
import { createDeck } from '../cards.js';
import { type RandomSource, shuffle } from '../random.js';

/** CSPRNG-backed source for production tables until VRF (Project 4) replaces it. */
export const cryptoRandom: RandomSource = { nextInt: (n) => randomInt(n) };

export const cryptoDeck = () => shuffle(createDeck(), cryptoRandom);
