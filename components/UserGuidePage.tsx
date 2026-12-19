'use client';

import '@/lib/i18n/init';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Header from './Header';
import Footer from './Footer';

/** Screenshots live in `public/userguide/`; personal data in them is blurred. */
const IMG_DIR = '/userguide/';

type Step = { key: string; images: string[] };
type Group = { id: string; steps: Step[] };
type TocItem = { id: string; labelKey: string; children?: TocItem[] };

const PERSONAL: Step[] = [
  { key: 'p1', images: ['a-01-trang-chu.webp'] },
  { key: 'p2', images: ['a-02-chon-cach-ky.webp'] },
  { key: 'p3', images: ['a-05-keo-o-ky.webp'] },
  { key: 'p4', images: ['a-06-nhap-cccd.webp'] },
  { key: 'p5', images: ['a-07-mua-luot-ky.webp'] },
  { key: 'p6', images: ['a-08-ma-thanh-toan.webp'] },
  { key: 'p7', images: ['a-09-thanh-toan-thanh-cong.webp'] },
  { key: 'p8', images: ['a-11-chon-chung-thu.webp'] },
  { key: 'p9', images: ['a-13-cho-xac-nhan-huong-dan.webp'] },
  { key: 'p10', images: ['vneid-sign-02.webp', 'vneid-sign-04.webp', 'vneid-sign-05.webp'] },
  { key: 'p11', images: ['a-14-ky-thanh-cong.webp'] },
];

const NO_CERT: Step[] = [
  { key: 'n1', images: ['vneid-register-01.webp', 'vneid-register-05.webp'] },
  { key: 'n2', images: ['vneid-register-13.webp', 'vneid-register-16.webp'] },
  { key: 'n3', images: ['n-n4-kiem-tra-lai-co-cts.webp'] },
];

const BUSINESS: Group[] = [
  {
    id: 'nguoi-soan',
    steps: [
      { key: 'b1', images: ['b-01-chon-trinh-ky.webp'] },
      { key: 'b2', images: ['b-03-chon-mau-quy-trinh.webp'] },
      { key: 'b3', images: ['b-04-nhan-vien.webp'] },
      { key: 'b4', images: ['b-07-cong-ty.webp'] },
      { key: 'b5', images: ['b-08-qr-cas-id.webp'] },
    ],
  },
  {
    id: 'nguoi-dai-dien',
    steps: [
      { key: 'b6', images: ['casid-business-02.webp', 'casid-business-04.webp', 'casid-business-05.webp'] },
      { key: 'b7', images: ['b-10-tien-do-step1.webp'] },
    ],
  },
  {
    id: 'nguoi-ky',
    steps: [
      { key: 'b8', images: ['c-02-link-ky-nhap-cccd.webp'] },
      { key: 'b9', images: ['c-04-link-ky-dong-y.webp'] },
      { key: 'b10', images: ['c-07-link-ky-xong.webp'] },
    ],
  },
  {
    id: 'cong-ty-ky',
    steps: [
      {
        key: 'b11',
        images: ['casid-ky-04.webp', 'casid-ky-06.webp', 'casid-ky-08.webp', 'casid-ky-10.webp'],
      },
      { key: 'b12', images: ['b-14-hoan-tat.webp'] },
    ],
  },
];

/** Business steps are numbered across groups: each group carries its first step number. */
const BUSINESS_NUMBERED = BUSINESS.map((group, i) => ({
  ...group,
  start: 1 + BUSINESS.slice(0, i).reduce((n, g) => n + g.steps.length, 0),
}));

const TERMS = ['cert', 'credit', 'token', 'codes', 'qr', 'verify'] as const;
const ERRORS = ['timeout', 'payExpired', 'tabClosed', 'badToken', 'linkLocked', 'qrExpired'] as const;
const PREPARE = ['pdf', 'vneid', 'casid'] as const;

const TOC: TocItem[] = [
  { id: 'chuan-bi', labelKey: 'userGuidePage.toc.prepare' },
  { id: 'tu-ky', labelKey: 'userGuidePage.toc.personal' },
  { id: 'chua-co-chung-thu', labelKey: 'userGuidePage.toc.noCert' },
  {
    id: 'trinh-ky',
    labelKey: 'userGuidePage.toc.business',
    children: BUSINESS.map((g) => ({ id: g.id, labelKey: `userGuidePage.groups.${g.id}` })),
  },
  { id: 'can-biet', labelKey: 'userGuidePage.toc.glossary' },
];

function tocIds(items: TocItem[]): string[] {
  return items.flatMap((item) => [item.id, ...(item.children ? tocIds(item.children) : [])]);
}

const SECTION_IDS = tocIds(TOC);

/** Phone screenshots (VNeID / Cas ID) sit side by side; web ones take the full width. */
const isPhone = (file: string) => /^(vneid|casid)-/.test(file);

function Heading({ id, as, children }: { id: string; as: 'h2' | 'h3'; children: ReactNode }) {
  const className =
    as === 'h2'
      ? 'scroll-mt-24 text-2xl font-semibold tracking-tight text-text-strong'
      : 'scroll-mt-24 mt-10 text-lg font-semibold text-text-strong';
  const Tag = as;
  return (
    <Tag id={id} className={className}>
      {children}
    </Tag>
  );
}

function TocList({
  items,
  depth,
  activeId,
  onPick,
}: {
  items: TocItem[];
  depth: number;
  activeId: string;
  onPick: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <ul className={depth === 0 ? 'mt-3 flex flex-col gap-2' : 'mt-1.5 flex flex-col gap-1.5 border-l border-border-subtle pl-3'}>
      {items.map((item) => {
        const active = item.id === activeId;
        return (
          <li key={item.id}>
            <a
              href={`#${item.id}`}
              onClick={() => onPick(item.id)}
              className={`block text-[13px] leading-snug hover:text-primary-strong ${
                active ? 'font-semibold text-primary-strong' : 'text-text-secondary'
              }`}
              aria-current={active ? 'location' : undefined}
            >
              {t(item.labelKey)}
            </a>
            {item.children && (
              <TocList items={item.children} depth={depth + 1} activeId={activeId} onPick={onPick} />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** One screenshot in a rounded frame; a click opens it full size. */
function Shot({ file, alt, onOpen }: { file: string; alt: string; onOpen: (src: string) => void }) {
  const { t } = useTranslation();
  const phone = isPhone(file);
  return (
    <button
      type="button"
      onClick={() => onOpen(IMG_DIR + file)}
      aria-label={t('userGuidePage.zoom', { name: alt })}
      className={`block cursor-zoom-in rounded-2xl border border-slate-300 bg-slate-50 p-2 shadow-sm transition hover:border-primary hover:shadow-md ${
        phone ? 'w-[150px] sm:w-[176px]' : 'w-full'
      }`}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- static guide screenshot, shown as is */}
      <img
        src={IMG_DIR + file}
        alt={alt}
        loading="lazy"
        className={`block h-auto w-full border border-slate-200 ${phone ? 'rounded-xl' : 'rounded-lg'}`}
      />
    </button>
  );
}

function StepList({ steps, start, onOpen }: { steps: Step[]; start: number; onOpen: (src: string) => void }) {
  const { t } = useTranslation();
  return (
    <ol className="mt-6 flex flex-col gap-10">
      {steps.map((step, i) => {
        const title = t(`userGuidePage.steps.${step.key}.title`);
        const phones = step.images.every(isPhone);
        return (
          <li key={step.key}>
            <p className="text-[15px] leading-relaxed text-text-secondary">
              <span className="mr-2 inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-primary px-1.5 text-xs font-semibold text-white">
                {start + i}
              </span>
              <span className="font-semibold text-text-strong">{title}</span>{' '}
              {t(`userGuidePage.steps.${step.key}.body`)}
            </p>
            <div className={`mt-4 ${phones ? 'flex flex-wrap gap-3' : 'flex flex-col gap-4'}`}>
              {step.images.map((file) => (
                <Shot key={file} file={file} alt={title} onOpen={onOpen} />
              ))}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function Lightbox({ src, onClose }: { src: string; onClose: () => void }) {
  const { t } = useTranslation();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('userGuidePage.zoomTitle')}
      onClick={onClose}
      className="fixed inset-0 z-50 flex cursor-zoom-out items-center justify-center bg-slate-900/80 p-4"
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- static guide screenshot, shown as is */}
      <img src={src} alt="" className="max-h-[92vh] max-w-full rounded-xl bg-white shadow-2xl" />
      <button
        type="button"
        onClick={onClose}
        className="absolute right-4 top-4 rounded-full bg-white/90 px-3 py-1.5 text-sm font-semibold text-text-strong"
      >
        {t('common.close')}
      </button>
    </div>
  );
}

function Table({ head, rows }: { head: [string, string]; rows: [string, string][] }) {
  return (
    <div className="mt-4 overflow-x-auto rounded-xl border border-border-subtle">
      <table className="w-full text-left text-[14px] leading-relaxed">
        <thead className="bg-[#F5FBF7] text-text-strong">
          <tr>
            <th className="w-1/3 px-4 py-2.5 font-semibold">{head[0]}</th>
            <th className="px-4 py-2.5 font-semibold">{head[1]}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([a, b]) => (
            <tr key={a} className="border-t border-border-subtle align-top">
              <td className="px-4 py-2.5 font-medium text-text-strong">{a}</td>
              <td className="px-4 py-2.5 text-text-secondary">{b}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function UserGuidePage() {
  const { t } = useTranslation();
  const [activeId, setActiveId] = useState(SECTION_IDS[0] ?? '');
  const [zoom, setZoom] = useState<string | null>(null);

  useEffect(() => {
    const update = () => {
      let current = SECTION_IDS[0] ?? '';
      for (const id of SECTION_IDS) {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top <= 200) current = id;
      }
      setActiveId(current);
    };
    // Headings are only measurable after mount.
    update();
    document.addEventListener('scroll', update, { passive: true, capture: true });
    return () => document.removeEventListener('scroll', update, { capture: true });
  }, []);

  const lead = 'text-base leading-relaxed text-text-secondary';

  return (
    <div className="flex min-h-screen flex-col bg-white text-text-main">
      <Header />
      <main className="flex-1">
        <div className="mx-auto grid max-w-6xl gap-10 px-4 py-8 sm:px-6 sm:py-10 lg:grid-cols-[16rem_minmax(0,1fr)] lg:items-start">
          <aside className="lg:sticky lg:top-6 lg:max-h-[calc(100vh-3rem)] lg:overflow-y-auto">
            <nav aria-label={t('userGuidePage.tocLabel')}>
              <div className="font-mono text-xs font-semibold uppercase tracking-widest text-primary-strong">
                {t('userGuidePage.tocLabel')}
              </div>
              <TocList items={TOC} depth={0} activeId={activeId} onPick={setActiveId} />
            </nav>
          </aside>

          <article className="min-w-0 max-w-3xl">
            <div className="font-mono text-xs font-semibold uppercase tracking-widest text-primary-strong">
              {t('userGuidePage.kicker')}
            </div>
            <h1 className="mt-3 text-4xl font-semibold tracking-tight text-text-strong sm:text-5xl">
              {t('userGuidePage.title')}
            </h1>
            <p className={`mt-4 ${lead}`}>{t('userGuidePage.lead')}</p>

            <section className="mt-10">
              <Heading id="chuan-bi" as="h2">
                {t('userGuidePage.toc.prepare')}
              </Heading>
              <ul className="mt-4 list-disc space-y-2 pl-5 text-[15px] leading-relaxed text-text-secondary">
                {PREPARE.map((k) => (
                  <li key={k}>{t(`userGuidePage.prepare.${k}`)}</li>
                ))}
              </ul>
            </section>

            <section className="mt-12 border-t border-border-subtle pt-10">
              <Heading id="tu-ky" as="h2">
                {t('userGuidePage.toc.personal')}
              </Heading>
              <p className={`mt-3 ${lead}`}>{t('userGuidePage.personalIntro')}</p>
              <StepList steps={PERSONAL} start={1} onOpen={setZoom} />
            </section>

            <section className="mt-12 border-t border-border-subtle pt-10">
              <Heading id="chua-co-chung-thu" as="h2">
                {t('userGuidePage.toc.noCert')}
              </Heading>
              <p className={`mt-3 ${lead}`}>{t('userGuidePage.noCertIntro')}</p>
              <div className="mt-4">
                <Shot file="n-n1-popup-chua-co-cts.webp" alt={t('userGuidePage.noCertAlt')} onOpen={setZoom} />
              </div>
              <StepList steps={NO_CERT} start={1} onOpen={setZoom} />
            </section>

            <section className="mt-12 border-t border-border-subtle pt-10">
              <Heading id="trinh-ky" as="h2">
                {t('userGuidePage.toc.business')}
              </Heading>
              <p className={`mt-3 ${lead}`}>{t('userGuidePage.businessIntro')}</p>
              {BUSINESS_NUMBERED.map((group) => (
                <div key={group.id}>
                  <Heading id={group.id} as="h3">
                    {t(`userGuidePage.groups.${group.id}`)}
                  </Heading>
                  <StepList steps={group.steps} start={group.start} onOpen={setZoom} />
                </div>
              ))}
            </section>

            <section className="mt-12 border-t border-border-subtle pt-10">
              <Heading id="can-biet" as="h2">
                {t('userGuidePage.toc.glossary')}
              </Heading>
              <Table
                head={[t('userGuidePage.termsHead.term'), t('userGuidePage.termsHead.meaning')]}
                rows={TERMS.map((k) => [t(`userGuidePage.terms.${k}.term`), t(`userGuidePage.terms.${k}.meaning`)])}
              />
              <Table
                head={[t('userGuidePage.errorsHead.issue'), t('userGuidePage.errorsHead.fix')]}
                rows={ERRORS.map((k) => [t(`userGuidePage.errors.${k}.issue`), t(`userGuidePage.errors.${k}.fix`)])}
              />
            </section>
          </article>
        </div>
      </main>
      <Footer />
      {zoom && <Lightbox src={zoom} onClose={() => setZoom(null)} />}
    </div>
  );
}
