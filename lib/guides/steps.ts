/**
 * Step-by-step app guides shown in the signing popups (GuideStepper).
 * Each step is one real screenshot (public/guides/<dir>/NN.webp, 430x956,
 * personal data already blurred) plus the spots to tap, in % of the image.
 * Texts live in i18n under `guides.<key>.steps.s<N>` and `guides.<key>.phases.<phase>`.
 */

export type GuideKey = 'vneidRegister' | 'vneidActivate' | 'vneidSign' | 'casidBusiness';

/** A spot to tap, in % of the screenshot (left, top, width, height). */
export type GuideHighlight = { x: number; y: number; w: number; h: number };

export type GuideStep = {
  highlights: GuideHighlight[];
  /** Phase (i18n key under `phases`) this step belongs to; steps of a phase are contiguous. */
  phase?: string;
  /** Screenshot number in the guide's folder (NN.webp) when it is not the step's own
   * (a guide that reuses another one's screenshots). */
  image?: number;
};

export type GuideDefinition = {
  /** Folder under public/guides. */
  dir: string;
  steps: GuideStep[];
};

const box = (x: number, y: number, w: number, h: number): GuideHighlight => ({ x, y, w, h });

export const GUIDES: Record<GuideKey, GuideDefinition> = {
  vneidRegister: {
    dir: 'vneid-register',
    steps: [
      { phase: 'login', highlights: [box(73.3, 30.0, 23.0, 10.0)] },
      { phase: 'register', highlights: [box(35.0, 51.6, 29.7, 13.1)] },
      { phase: 'register', highlights: [box(4.7, 11.8, 92.1, 5.0)] },
      { phase: 'register', highlights: [box(3.3, 23.1, 57.3, 4.2)] },
      { phase: 'provider', highlights: [box(69.7, 23.5, 26.1, 11.7)] },
      { phase: 'provider', highlights: [box(4.2, 84.5, 91.8, 6.7)] },
      { phase: 'provider', highlights: [box(3.3, 92.0, 93.5, 5.2)] },
      { phase: 'create', highlights: [] },
      { phase: 'create', highlights: [box(3.5, 80.8, 93.0, 8.6), box(3.3, 92.0, 93.5, 5.2)] },
      { phase: 'create', highlights: [box(5.1, 52.7, 89.5, 6.3)] },
      { phase: 'create', highlights: [box(7.0, 86.8, 86.0, 5.3)] },
      { phase: 'create', highlights: [] },
      { phase: 'activate', highlights: [box(3.3, 89.4, 93.5, 5.3)] },
      { phase: 'activate', highlights: [] },
      { phase: 'check', highlights: [box(3.5, 23.1, 93.2, 4.5)] },
      { phase: 'check', highlights: [box(2.2, 15.3, 96.0, 23.5)] },
    ],
  },
  /** Activate a certificate already registered on VNeID: reuses the register guide's screenshots. */
  vneidActivate: {
    dir: 'vneid-register',
    steps: [
      { phase: 'open', image: 1, highlights: [box(73.3, 30.0, 23.0, 10.0)] },
      { phase: 'open', image: 2, highlights: [box(35.0, 51.6, 29.7, 13.1)] },
      { phase: 'open', image: 15, highlights: [box(3.5, 23.1, 93.2, 4.5)] },
      { phase: 'pick', image: 16, highlights: [box(2.2, 15.3, 96.0, 23.5)] },
      { phase: 'share', image: 8, highlights: [] },
      {
        phase: 'share',
        image: 9,
        highlights: [box(3.5, 80.8, 93.0, 8.6), box(3.3, 92.0, 93.5, 5.2)],
      },
      { phase: 'activate', image: 13, highlights: [box(3.3, 89.4, 93.5, 5.3)] },
      { phase: 'activate', image: 14, highlights: [] },
    ],
  },
  vneidSign: {
    dir: 'vneid-sign',
    steps: [
      { highlights: [box(61.5, 91.0, 16.8, 6.1)] },
      { highlights: [box(3.5, 24.9, 93.7, 13.0)] },
      { highlights: [box(3.7, 59.0, 92.5, 8.8)] },
      { highlights: [box(3.5, 68.7, 93.0, 5.2)] },
      { highlights: [] },
    ],
  },
  casidBusiness: {
    dir: 'casid-business',
    steps: [
      { phase: 'scan', highlights: [box(37.5, 91.2, 24.5, 7.4)] },
      { phase: 'scan', highlights: [box(14.9, 34.3, 69.2, 31.3)] },
      { phase: 'confirm', highlights: [box(14.2, 55.3, 78.3, 4.7)] },
      { phase: 'confirm', highlights: [box(3.5, 29.5, 92.3, 13.8), box(3.5, 82.5, 92.3, 6.5)] },
      { phase: 'confirm', highlights: [box(50.1, 90.6, 45.5, 5.8)] },
      { phase: 'confirm', highlights: [box(3.5, 11.1, 92.3, 13.5), box(0, 91.2, 100, 6.2)] },
      { phase: 'track', highlights: [box(3.5, 32.8, 92.5, 10.8)] },
      { phase: 'track', highlights: [box(3.5, 15.7, 92.5, 7.4), box(3.5, 52.4, 92.5, 11.4)] },
      { phase: 'track', highlights: [box(3.5, 48.1, 92.5, 18.8)] },
    ],
  },
};

/** Served path of step `index` (0-based) of a guide. */
export function guideImageSrc(guide: GuideKey, index: number): string {
  const { dir, steps } = GUIDES[guide];
  const number = steps[index]?.image ?? index + 1;
  return `/guides/${dir}/${String(number).padStart(2, '0')}.webp`;
}

/** The guide's phases in order, each with the index of its first step. */
export function guidePhases(guide: GuideKey): { key: string; start: number }[] {
  const phases: { key: string; start: number }[] = [];
  GUIDES[guide].steps.forEach((step, index) => {
    if (step.phase && phases[phases.length - 1]?.key !== step.phase) {
      phases.push({ key: step.phase, start: index });
    }
  });
  return phases;
}
