import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { GUIDE_IMAGES } from './userGuideImages';

const root = fileURLToPath(new URL('../', import.meta.url));
const imageDir = `${root}public/userguide/`;

describe('GUIDE_IMAGES', () => {
  it('lists every screenshot on disk with its real size', async () => {
    const onDisk = await Promise.all(
      readdirSync(imageDir)
        .filter((file) => file.endsWith('.webp'))
        .map(async (file) => {
          const { width, height } = await sharp(imageDir + file).metadata();
          return [file, [width, height]] as const;
        })
    );
    expect(GUIDE_IMAGES).toEqual(Object.fromEntries(onDisk));
  });

  it('has no screenshot the guide does not show', () => {
    const page = readFileSync(`${root}components/UserGuidePage.tsx`, 'utf8');
    expect(Object.keys(GUIDE_IMAGES).filter((file) => !page.includes(file))).toEqual([]);
  });
});
