'use client';

import '@/lib/i18n/init';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { GUIDE_IMAGES, type GuideImage } from '@/lib/userGuideImages';
import Header from './Header';
import Footer from './Footer';

/** Screenshots live in `public/userguide/`; personal data in them is blurred. */
const IMG_DIR = '/userguide/';

/** One numbered step: text from `steps.<key>.{title,body}`, then its screenshots.
 * A step with `note` is an "if…" aside: shown as a callout after the numbered steps. */
type Step = { key: string; images: GuideImage[]; note?: 'tip' | 'warn' };
/** A case the reader may be in: `cases.<key>.{title,when}`, then either its own
 * steps or sub-cases. `id` is the page anchor, so it is unique even when two
 * cases share a `key` (the same role in two workflow templates). */
type Case = {
  id: string;
  key: string;
  steps?: Step[];
  children?: Case[];
  /** `next.<key>`: where the document goes once this signer is done. */
  next?: string;
};
/** A part of the guide: `sections.<key>.{title,intro}`, steps every case starts
 * with, then the cases. */
type Section = {
  id: string;
  key: string;
  shared: Step[];
  cases: Case[];
  /** Intro table: `sections.<key>.cols.*` headers, one row per listed case
   * (anchor) with `cases.<key>.cells.*`. */
  summary: { cols: string[]; rows: string[] };
};
type TocItem = { id: string; num: string; label: string; children?: TocItem[] };

// ---------------------------------------------------------------- I. Cas ID

/** Per sign-type case (SignerConfigPanel): whether the signer is also notified
 * in Cas ID, and what they pick in the app. App screenshots: casid-personal-NN. */
type CasidChoice = 'identity' | 'pickBusiness' | 'fixedBusiness' | null;

const CHOICE_STEP: Record<Exclude<CasidChoice, null>, Step> = {
  identity: { key: 'kIdentity', images: ['casid-personal-02.webp'] },
  // No screenshot of the business picker yet: text only.
  pickBusiness: { key: 'kPickBusiness', images: [] },
  fixedBusiness: { key: 'kFixedBusiness', images: [] },
};

function casidSteps(
  placeKey: string,
  panel: GuideImage,
  notified: boolean,
  choice: CasidChoice
): Step[] {
  return [
    { key: `kPlace.${placeKey}`, images: [panel] },
    { key: 'kQr', images: ['k-03-qr-cas-id.webp'] },
    notified
      ? { key: 'kNotify', images: ['casid-ky-03.webp', 'casid-ky-04.webp'] }
      : { key: 'kScan', images: ['casid-business-02.webp'] },
    { key: 'kTap', images: ['casid-personal-01.webp'] },
    ...(choice ? [CHOICE_STEP[choice]] : []),
    ...(choice === 'pickBusiness' || choice === 'fixedBusiness'
      ? CASID_APP_SIGN_BUSINESS
      : CASID_APP_SIGN),
    { key: 'kDownload', images: ['k-04-ky-thanh-cong.webp'] },
  ];
}

/** Signing itself in the Cas ID app, once the document is open. */
const CASID_APP_SIGN: Step[] = [
  { key: 'kSignature', images: ['casid-personal-03.webp'] },
  { key: 'kCertPin', images: ['casid-personal-04.webp', 'casid-personal-05.webp'] },
  { key: 'kWait', images: ['casid-personal-06.webp', 'casid-personal-07.webp'] },
];

/** The same, signing as a business: seal image and business certificate
 * (same screenshots as the company step, COMPANY_SIGN). */
const CASID_APP_SIGN_BUSINESS: Step[] = [
  { key: 'kSeal', images: ['casid-ky-06.webp'] },
  { key: 'kBizCertPin', images: ['casid-ky-08.webp', 'casid-personal-05.webp'] },
  { key: 'kWait', images: ['casid-personal-06.webp', 'casid-ky-10.webp'] },
];

const CASID: Section = {
  id: 'ky-casid',
  key: 'casid',
  shared: [{ key: 'kUpload', images: [] }],
  summary: {
    cols: ['input', 'notify', 'as'],
    rows: [
      'casid-none',
      'casid-personal-cccd',
      'casid-personal-empty',
      'casid-business-cccd',
      'casid-business-mst',
      'casid-business-empty',
    ],
  },
  cases: [
    {
      id: 'casid-none',
      key: 'casidNone',
      steps: casidSteps('none', 'k-panel-1.webp', false, 'identity'),
    },
    {
      id: 'casid-personal',
      key: 'casidPersonal',
      children: [
        {
          id: 'casid-personal-cccd',
          key: 'casidPersonalCccd',
          steps: casidSteps('personalCccd', 'k-panel-21.webp', true, null),
        },
        {
          id: 'casid-personal-empty',
          key: 'casidPersonalEmpty',
          steps: casidSteps('personalEmpty', 'k-panel-22.webp', false, null),
        },
      ],
    },
    {
      id: 'casid-business',
      key: 'casidBusiness',
      children: [
        {
          id: 'casid-business-cccd',
          key: 'casidBusinessCccd',
          steps: casidSteps('businessCccd', 'k-panel-31.webp', true, 'pickBusiness'),
        },
        {
          id: 'casid-business-mst',
          key: 'casidBusinessCccdMst',
          steps: casidSteps('businessCccdMst', 'k-panel-32.webp', true, 'fixedBusiness'),
        },
        {
          id: 'casid-business-empty',
          key: 'casidBusinessEmpty',
          steps: casidSteps('businessEmpty', 'k-panel-33.webp', false, 'pickBusiness'),
        },
      ],
    },
  ],
};

// ---------------------------------------------------------------- II. VNeID

/** "Sign yourself with VNeID": the credit check runs first, then the certificate
 * lookup (VneidSignerPanel) -- one case per outcome. */
/** Picking the certificate and confirming in VNeID: the end of every VNeID case,
 * repeated in each so no case sends the reader elsewhere. */
const VNEID_SIGN: Step[] = [
  { key: 'p8', images: ['a-11-chon-chung-thu.webp'] },
  { key: 'p9', images: ['a-13-cho-xac-nhan-huong-dan.webp'] },
  { key: 'p10', images: ['vneid-sign-02.webp', 'vneid-sign-04.webp', 'vneid-sign-05.webp'] },
  { key: 'p11', images: ['a-14-ky-thanh-cong.webp'] },
  { key: 'vTimeout', images: [], note: 'warn' },
];

const VNEID: Section = {
  id: 'tu-ky',
  key: 'vneid',
  shared: [
    { key: 'vChoose', images: [] },
    { key: 'p3', images: ['a-05-keo-o-ky.webp'] },
    { key: 'p4', images: ['a-06-nhap-cccd.webp'] },
  ],
  summary: {
    cols: ['shows'],
    rows: ['vneid-no-credit', 'vneid-no-cert', 'vneid-not-activated', 'vneid-has-cert'],
  },
  cases: [
    {
      id: 'vneid-no-credit',
      key: 'vNoCredit',
      steps: [
        { key: 'p5', images: ['a-07-mua-luot-ky.webp'] },
        { key: 'p6', images: ['a-08-ma-thanh-toan.webp'] },
        { key: 'p7', images: ['a-09-thanh-toan-thanh-cong.webp'] },
        { key: 'vAfterPay', images: [] },
        ...VNEID_SIGN,
      ],
    },
    {
      id: 'vneid-no-cert',
      key: 'vNoCert',
      steps: [
        { key: 'vNoCertPopup', images: ['n-n1-popup-chua-co-cts.webp'] },
        { key: 'n1', images: ['vneid-register-01.webp', 'vneid-register-05.webp'] },
        { key: 'n2', images: ['vneid-register-13.webp', 'vneid-register-16.webp'] },
        { key: 'n3', images: ['n-n4-kiem-tra-lai-co-cts.webp'] },
        ...VNEID_SIGN,
      ],
    },
    {
      id: 'vneid-not-activated',
      key: 'vNotActivated',
      steps: [
        { key: 'vNotActPopup', images: ['n-chua-kich-hoat.webp'] },
        {
          key: 'vActivate',
          images: ['vneid-activate-01.webp', 'vneid-activate-02.webp', 'vneid-activate-03.webp'],
        },
        { key: 'n3', images: ['n-n4-kiem-tra-lai-co-cts.webp'] },
        ...VNEID_SIGN,
      ],
    },
    { id: 'vneid-has-cert', key: 'vHasCert', steps: VNEID_SIGN },
  ],
};

// ---------------------------------------------------------------- III. Business

type Template = 'employee' | 'employeeCompany' | 'employeeDirectorCompany';

/** The sender composes on the web, the business confirms (and pays) on Cas ID. */
function senderSteps(template: Template): Step[] {
  return [
    { key: 'b3', images: ['b-04-nhan-vien.webp'] },
    ...(template === 'employeeDirectorCompany' ? [{ key: 'bDirector', images: [] }] : []),
    template === 'employee'
      ? { key: 'bSubmit', images: [] }
      : { key: 'b4', images: ['b-07-cong-ty.webp'] },
    { key: 'b5', images: ['b-08-qr-cas-id.webp'] },
    {
      key: 'b6',
      images: ['casid-business-02.webp', 'casid-business-04.webp', 'casid-business-05.webp'],
    },
    { key: 'b7', images: ['b-10-tien-do-step1.webp'] },
  ];
}

/** A VNeID signer opens their link (employee, or a director on VNeID). */
const LINK_OPEN: Step[] = [
  { key: 'bEmail', images: ['c-01-link-ky-mo.webp'] },
  { key: 'b8', images: ['c-02-link-ky-nhap-cccd.webp'] },
  { key: 'bRead', images: ['c-03-link-ky-xem-tai-lieu.webp'] },
];

const LINK_NO_CERT: Step[] = [
  { key: 'bNoCertLink', images: ['n-m1-link-chua-co-cts.webp'] },
  { key: 'bGuideLink', images: ['n-m2-link-huong-dan-dang-ky.webp'] },
  { key: 'n1', images: ['vneid-register-01.webp', 'vneid-register-05.webp'] },
  { key: 'n2', images: ['vneid-register-13.webp', 'vneid-register-16.webp'] },
  { key: 'bRecheckLink', images: [] },
  // After the recheck the certificate list opens: sign from there.
  {
    key: 'bPickConfirm',
    images: ['vneid-sign-02.webp', 'vneid-sign-04.webp', 'vneid-sign-05.webp'],
  },
  { key: 'b10', images: ['c-07-link-ky-xong.webp'] },
  { key: 'bNotActLink', images: [], note: 'warn' },
];

const LINK_SIGN: Step[] = [
  { key: 'b9', images: ['c-04-link-ky-dong-y.webp'] },
  {
    key: 'bPickConfirm',
    images: ['vneid-sign-02.webp', 'vneid-sign-04.webp', 'vneid-sign-05.webp'],
  },
  { key: 'b10', images: ['c-07-link-ky-xong.webp'] },
  { key: 'bReject', images: [], note: 'warn' },
];

const DOWNLOAD_FINAL: Step = { key: 'b12', images: ['b-14-hoan-tat.webp'] };

/** The company in Cas ID: one step per screen, signing as the business. */
const COMPANY_SIGN: Step[] = [
  { key: 'b11', images: ['casid-ky-03.webp', 'casid-ky-04.webp'] },
  { key: 'kTap', images: ['casid-personal-01.webp'] },
  ...CASID_APP_SIGN_BUSINESS,
  DOWNLOAD_FINAL,
];

/** An employee or director on Cas ID: always signs as a person, so there is no
 * identity step. Only the notification step differs. */
const personalCasidSteps = (notifyKey: 'bEmpNotify' | 'bDirNotify'): Step[] => [
  { key: notifyKey, images: ['casid-ky-03.webp', 'casid-ky-04.webp'] },
  { key: 'kTap', images: ['casid-personal-01.webp'] },
  ...CASID_APP_SIGN,
];

/** Every template spells out each signer's steps in full: no "same as" pointers. */
function templateCase(id: string, key: string, template: Template): Case {
  const last = template === 'employee';
  const withFinal = (steps: Step[]) => (last ? [...steps, DOWNLOAD_FINAL] : steps);
  const next =
    template === 'employeeCompany'
      ? 'nextCompany'
      : template === 'employeeDirectorCompany'
        ? 'nextDirector'
        : undefined;
  const children: Case[] = [
    { id: `${id}-sender`, key: 'roleSender', steps: senderSteps(template) },
    { id: `${id}-link`, key: 'roleLink', steps: LINK_OPEN },
    { id: `${id}-no-cert`, key: 'roleNoCert', steps: withFinal(LINK_NO_CERT), next },
    { id: `${id}-has-cert`, key: 'roleHasCert', steps: withFinal(LINK_SIGN), next },
    {
      id: `${id}-employee-casid`,
      key: 'roleEmployeeCasid',
      steps: withFinal(personalCasidSteps('bEmpNotify')),
      next,
    },
  ];
  if (template === 'employeeDirectorCompany') {
    children.push(
      {
        id: `${id}-director-vneid`,
        key: 'roleDirectorVneid',
        steps: [...LINK_OPEN, ...LINK_SIGN, { key: 'bDirNoCert', images: [], note: 'tip' }],
        next: 'nextCompanyAfterDirector',
      },
      {
        id: `${id}-director-casid`,
        key: 'roleDirectorCasid',
        steps: personalCasidSteps('bDirNotify'),
        next: 'nextCompanyAfterDirector',
      }
    );
  }
  if (template !== 'employee') {
    children.push({ id: `${id}-company`, key: 'roleCompany', steps: COMPANY_SIGN });
  }
  return { id, key, children };
}

const BUSINESS: Section = {
  id: 'trinh-ky',
  key: 'business',
  shared: [
    { key: 'bChoose', images: [] },
    { key: 'b2', images: ['b-03-chon-mau-quy-trinh.webp'] },
  ],
  summary: { cols: ['order', 'credits'], rows: ['tk-nv', 'tk-nv-ct', 'tk-nv-gd-ct'] },
  cases: [
    templateCase('tk-nv', 'tplEmployee', 'employee'),
    templateCase('tk-nv-ct', 'tplEmployeeCompany', 'employeeCompany'),
    templateCase('tk-nv-gd-ct', 'tplEmployeeDirectorCompany', 'employeeDirectorCompany'),
    // Rendered as a lookup table (ISSUES), not as steps.
    { id: 'tk-issues', key: 'issues' },
  ],
};

const ISSUES = [
  'iNoEmail',
  'iLocked',
  'iExpired',
  'iRejected',
  'iCancel',
  'iQrExpired',
  'iNoCredit',
] as const;

const SECTIONS: Section[] = [CASID, VNEID, BUSINESS];
const METHODS = ['casid', 'vneid', 'business'] as const;
const CHOOSE_ROWS = ['who', 'cost', 'needs', 'notify'] as const;
const ROMAN = ['I', 'II', 'III', 'IV', 'V'];

const TERMS = ['cert', 'credit', 'token', 'codes', 'qr', 'verify'] as const;
const ERRORS = [
  'timeout',
  'payExpired',
  'tabClosed',
  'badToken',
  'linkLocked',
  'qrExpired',
] as const;
const PREPARE = ['pdf', 'vneid', 'casid'] as const;

/** "1.", "1.1." for a case at `path` (1-based indexes from the section down). */
const caseNumber = (path: number[]) => `${path.join('.')}.`;

type Located = { num: string; key: string; parentKey?: string };

/** Every case by anchor: its full number ("III.1.2") and keys, for links and tables. */
function locateCases(): Map<string, Located> {
  const map = new Map<string, Located>();
  const walk = (cases: Case[], roman: string, parent: number[], parentKey?: string) =>
    cases.forEach((c, i) => {
      const path = [...parent, i + 1];
      map.set(c.id, { num: `${roman}.${path.join('.')}`, key: c.key, parentKey });
      if (c.children) walk(c.children, roman, path, c.key);
    });
  SECTIONS.forEach((s, i) => walk(s.cases, ROMAN[i] ?? '', []));
  return map;
}
const CASE_INDEX = locateCases();

function caseToc(cases: Case[], parent: number[], t: (k: string) => string): TocItem[] {
  return cases.map((c, i) => {
    const path = [...parent, i + 1];
    return {
      id: c.id,
      num: caseNumber(path),
      label: t(`userGuidePage.cases.${c.key}.short`),
      children: c.children ? caseToc(c.children, path, t) : undefined,
    };
  });
}

function buildToc(t: (k: string) => string): TocItem[] {
  return [
    { id: 'chuan-bi', num: '', label: t('userGuidePage.toc.prepare') },
    { id: 'chon-cach-ky', num: '', label: t('userGuidePage.toc.choose') },
    ...SECTIONS.map((s, i) => ({
      id: s.id,
      num: `${ROMAN[i]}.`,
      label: t(`userGuidePage.sections.${s.key}.title`),
      children: caseToc(s.cases, [], t),
    })),
    { id: 'can-biet', num: '', label: t('userGuidePage.toc.glossary') },
  ];
}

function tocIds(items: TocItem[]): string[] {
  return items.flatMap((item) => [item.id, ...(item.children ? tocIds(item.children) : [])]);
}

/** Anchors from the top-level item down to `id`: the TOC opens only this branch. */
function tocTrail(items: TocItem[], id: string): string[] {
  for (const item of items) {
    if (item.id === id) return [item.id];
    const sub = item.children ? tocTrail(item.children, id) : [];
    if (sub.length) return [item.id, ...sub];
  }
  return [];
}

/** Phone screenshots (VNeID / Cas ID) sit side by side; web ones take the full width. */
const isPhone = (file: string) => /^(vneid|casid)-/.test(file);
/** Cropped web panels (k-panel-*): narrow, not full width. */
const isPanel = (file: string) => file.startsWith('k-panel-');

const HEADING_CLASS = {
  h2: 'scroll-mt-24 text-2xl font-semibold tracking-tight text-text-strong',
  h3: 'scroll-mt-24 mt-14 text-xl font-semibold text-text-strong',
  h4: 'scroll-mt-24 mt-10 text-lg font-semibold text-text-strong',
} as const;

function Heading({
  id,
  as,
  children,
}: {
  id: string;
  as: 'h2' | 'h3' | 'h4';
  children: ReactNode;
}) {
  const Tag = as;
  return (
    <Tag id={id} className={HEADING_CLASS[as]}>
      {children}
    </Tag>
  );
}

/** Small uppercase label above a block. */
function Eyebrow({ children }: { children: ReactNode }) {
  return (
    <div className="font-mono text-xs font-semibold uppercase tracking-widest text-primary-strong">
      {children}
    </div>
  );
}

const TOC_NUM_WIDTH = ['w-7', 'w-5', 'w-8'];

function TocList({
  items,
  depth,
  activeId,
  trail,
  onPick,
}: {
  items: TocItem[];
  depth: number;
  activeId: string;
  trail: string[];
  onPick: (id: string) => void;
}) {
  return (
    <ul
      className={
        depth === 0
          ? 'mt-3 flex flex-col gap-1'
          : 'mt-0.5 mb-1.5 flex flex-col gap-0.5 border-l border-border-subtle pl-2 ml-3'
      }
    >
      {items.map((item) => {
        const active = item.id === activeId;
        const open = item.children && item.children.length > 0 && trail.includes(item.id);
        const top = depth === 0;
        return (
          <li key={item.id} className={top && item.children ? 'mt-1.5' : undefined}>
            <a
              href={`#${item.id}`}
              onClick={() => onPick(item.id)}
              aria-current={active ? 'location' : undefined}
              className={`flex gap-1 rounded-md px-2 py-1 text-[13px] leading-snug transition-colors hover:bg-[#F5FBF7] hover:text-primary-strong ${
                active
                  ? 'bg-[#EAF6EE] font-semibold text-primary-strong'
                  : top
                    ? 'font-semibold text-text-strong'
                    : 'text-text-secondary'
              }`}
            >
              {item.num && (
                <span
                  className={`${TOC_NUM_WIDTH[depth] ?? 'w-8'} shrink-0 tabular-nums ${active ? '' : 'text-text-muted'}`}
                >
                  {item.num}
                </span>
              )}
              <span>{item.label}</span>
            </a>
            {open && (
              <TocList
                items={item.children!}
                depth={depth + 1}
                activeId={activeId}
                trail={trail}
                onPick={onPick}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** One screenshot in a rounded frame; a click opens it full size. */
function Shot({
  file,
  alt,
  onOpen,
}: {
  file: GuideImage;
  alt: string;
  onOpen: (src: string) => void;
}) {
  const { t } = useTranslation();
  const [width, height] = GUIDE_IMAGES[file];
  const phone = isPhone(file);
  const panel = isPanel(file);
  return (
    <button
      type="button"
      onClick={() => onOpen(IMG_DIR + file)}
      aria-label={t('userGuidePage.zoom', { name: alt })}
      className={`block cursor-zoom-in rounded-2xl border border-slate-300 bg-slate-50 p-2 shadow-sm transition hover:border-primary hover:shadow-md ${
        phone ? 'w-[150px] sm:w-[176px]' : panel ? 'w-full max-w-[340px]' : 'w-full'
      }`}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- static guide screenshot, shown as is */}
      <img
        src={IMG_DIR + file}
        alt={alt}
        width={width}
        height={height}
        loading="lazy"
        className={`block h-auto w-full border border-slate-200 ${phone ? 'rounded-xl' : 'rounded-lg'}`}
      />
    </button>
  );
}

/** Guide text with UI labels picked out: "Label" becomes a label chip, and the
 * arrows of a menu path ("A" → "B") a muted separator. */
function Rich({ text }: { text: string }) {
  const parts = text.split(/("[^"]+"|→)/);
  return (
    <>
      {parts.map((part, i) =>
        part === '→' ? (
          <span key={i} className="mx-0.5 text-text-muted" aria-label="→">
            ›
          </span>
        ) : part.startsWith('"') && part.endsWith('"') && part.length > 2 ? (
          <span
            key={i}
            className="whitespace-nowrap rounded-md border border-slate-200 bg-slate-50 px-1.5 py-px text-[0.92em] font-medium text-text-strong"
          >
            {part.slice(1, -1)}
          </span>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        )
      )}
    </>
  );
}

/** Text of a step: title, optional body, optional sub-actions (`list`). */
function useStepText(key: string) {
  const { t } = useTranslation();
  const list = t(`userGuidePage.steps.${key}.list`, { returnObjects: true, defaultValue: [] });
  return {
    title: t(`userGuidePage.steps.${key}.title`),
    body: t(`userGuidePage.steps.${key}.body`),
    list: Array.isArray(list) ? (list as string[]) : [],
  };
}

function SubActions({ items }: { items: string[] }) {
  if (items.length === 0) return null;
  return (
    <ol className="mt-2 flex flex-col gap-1.5">
      {items.map((item, i) => (
        <li key={i} className="flex gap-2.5 text-[15px] leading-relaxed text-text-secondary">
          <span className="mt-[3px] inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-primary/40 text-[11px] font-semibold text-primary-strong">
            {String.fromCharCode(97 + i)}
          </span>
          <span>
            <Rich text={item} />
          </span>
        </li>
      ))}
    </ol>
  );
}

function StepItem({ step, n, onOpen }: { step: Step; n: number; onOpen: (src: string) => void }) {
  const { title, body, list } = useStepText(step.key);
  const phones = step.images.every(isPhone);
  return (
    <li className="flex gap-3">
      <span className="mt-0.5 inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 text-xs font-semibold text-white">
        {n}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[15px] font-semibold leading-snug text-text-strong">
          <Rich text={title} />
        </p>
        <SubActions items={list} />
        {body && (
          <p className="mt-2 text-[15px] leading-relaxed text-text-secondary">
            <Rich text={body} />
          </p>
        )}
        {step.images.length > 0 && (
          <div className={`mt-4 ${phones ? 'flex flex-wrap gap-3' : 'flex flex-col gap-4'}`}>
            {step.images.map((file) => (
              <Shot key={file} file={file} alt={title.replaceAll('"', '')} onOpen={onOpen} />
            ))}
          </div>
        )}
      </div>
    </li>
  );
}

const NOTE_CLASS = {
  tip: 'border-sky-200 bg-sky-50',
  warn: 'border-amber-200 bg-amber-50',
} as const;

function Note({ step }: { step: Step & { note: 'tip' | 'warn' } }) {
  const { t } = useTranslation();
  const { title, body, list } = useStepText(step.key);
  return (
    <div className={`rounded-xl border px-4 py-3 ${NOTE_CLASS[step.note]}`}>
      <p className="text-[15px] font-semibold leading-snug text-text-strong">
        {t(`userGuidePage.note.${step.note}`)}: <Rich text={title} />
      </p>
      {body && (
        <p className="mt-1.5 text-[15px] leading-relaxed text-text-secondary">
          <Rich text={body} />
        </p>
      )}
      <SubActions items={list} />
    </div>
  );
}

/** Numbered steps, then the "if…" asides as callouts. */
function StepList({ steps, onOpen }: { steps: Step[]; onOpen: (src: string) => void }) {
  const main = steps.filter((s) => !s.note);
  const notes = steps.filter((s): s is Step & { note: 'tip' | 'warn' } => Boolean(s.note));
  return (
    <>
      <ol className="mt-6 flex flex-col gap-9">
        {main.map((step, i) => (
          <StepItem key={step.key} step={step} n={i + 1} onOpen={onOpen} />
        ))}
      </ol>
      {notes.length > 0 && (
        <div className="mt-8 flex flex-col gap-3">
          {notes.map((step) => (
            <Note key={step.key} step={step} />
          ))}
        </div>
      )}
    </>
  );
}

/** A case: its heading and "when" line, then its steps or its sub-cases. */
function CaseBlock({
  item,
  path,
  onOpen,
}: {
  item: Case;
  path: number[];
  onOpen: (src: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div>
      <Heading id={item.id} as={path.length === 1 ? 'h3' : 'h4'}>
        {caseNumber(path)} {t(`userGuidePage.cases.${item.key}.title`)}
      </Heading>
      <p className="mt-2 text-[15px] leading-relaxed text-text-secondary">
        <span className="font-semibold text-text-strong">{t('userGuidePage.appliesTo')}</span>{' '}
        {t(`userGuidePage.cases.${item.key}.when`)}
      </p>
      {item.steps && <StepList steps={item.steps} onOpen={onOpen} />}
      {item.next && (
        <p className="mt-6 text-[15px] leading-relaxed text-text-secondary">
          <span aria-hidden="true">→ </span>
          {t(`userGuidePage.next.${item.next}`)}
        </p>
      )}
      {item.children?.map((child, i) => (
        <CaseBlock key={child.id} item={child} path={[...path, i + 1]} onOpen={onOpen} />
      ))}
    </div>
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

function Table({
  head,
  rows,
  firstCol = 'w-1/3',
}: {
  head: string[];
  rows: ReactNode[][];
  firstCol?: string;
}) {
  return (
    <div className="mt-4 overflow-x-auto rounded-xl border border-border-subtle">
      <table className="w-full text-left text-[14px] leading-relaxed">
        <thead className="bg-[#F5FBF7] text-text-strong">
          <tr>
            {head.map((h, i) => (
              <th
                key={i}
                className={`px-4 py-2.5 align-bottom font-semibold ${i === 0 ? firstCol : ''}`}
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, r) => (
            <tr key={r} className="border-t border-border-subtle align-top">
              {row.map((cell, i) => (
                <td
                  key={i}
                  className={`px-4 py-2.5 ${i === 0 ? 'font-medium text-text-strong' : 'text-text-secondary'}`}
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Intro table of a section: one row per case, linking to it. */
function SummaryTable({ section }: { section: Section }) {
  const { t } = useTranslation();
  const head = [
    t(`userGuidePage.sections.${section.key}.cols.case`),
    ...section.summary.cols.map((c) => t(`userGuidePage.sections.${section.key}.cols.${c}`)),
  ];
  const rows = section.summary.rows.map((id) => {
    const at = CASE_INDEX.get(id)!;
    const label = [at.parentKey, at.key]
      .filter(Boolean)
      .map((k) => t(`userGuidePage.cases.${k}.short`))
      .join(' · ');
    return [
      <a key="l" href={`#${id}`} className="text-primary-strong underline-offset-2 hover:underline">
        <span className="tabular-nums text-text-muted">
          {at.num.split('.').slice(1).join('.')}.
        </span>{' '}
        {label}
      </a>,
      ...section.summary.cols.map((c) => t(`userGuidePage.cases.${at.key}.cells.${c}`)),
    ];
  });
  return <Table head={head} rows={rows} firstCol="w-[30%]" />;
}

export function UserGuidePage() {
  const { t } = useTranslation();
  const toc = buildToc(t);
  const [activeId, setActiveId] = useState('chuan-bi');
  const [zoom, setZoom] = useState<string | null>(null);

  useEffect(() => {
    const ids = tocIds(buildToc((k) => k));
    const update = () => {
      let current = ids[0] ?? '';
      for (const id of ids) {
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

  const trail = tocTrail(toc, activeId);
  const lead = 'text-base leading-relaxed text-text-secondary';

  return (
    <div className="flex min-h-screen flex-col bg-white text-text-main">
      <Header />
      <main className="flex-1">
        <div className="mx-auto grid max-w-6xl gap-10 px-4 py-8 sm:px-6 sm:py-10 lg:grid-cols-[16rem_minmax(0,1fr)] lg:items-start">
          <aside className="lg:sticky lg:top-6 lg:max-h-[calc(100vh-3rem)] lg:overflow-y-auto lg:pr-1">
            <nav aria-label={t('userGuidePage.tocLabel')}>
              <Eyebrow>{t('userGuidePage.tocLabel')}</Eyebrow>
              <TocList
                items={toc}
                depth={0}
                activeId={activeId}
                trail={trail}
                onPick={setActiveId}
              />
            </nav>
          </aside>

          <article className="min-w-0 max-w-3xl">
            <Eyebrow>{t('userGuidePage.kicker')}</Eyebrow>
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
              <Heading id="chon-cach-ky" as="h2">
                {t('userGuidePage.toc.choose')}
              </Heading>
              <p className={`mt-3 ${lead}`}>{t('userGuidePage.choose.intro')}</p>
              <div className="mt-5">
                <Shot
                  file="a-02-chon-cach-ky.webp"
                  alt={t('userGuidePage.choose.imageAlt')}
                  onOpen={setZoom}
                />
              </div>
              <Table
                firstCol="w-[19%]"
                head={[
                  '',
                  ...SECTIONS.map(
                    (s, i) => `${ROMAN[i]}. ${t(`userGuidePage.sections.${s.key}.title`)}`
                  ),
                ]}
                rows={[
                  ...CHOOSE_ROWS.map((r) => [
                    t(`userGuidePage.choose.rows.${r}.label`),
                    ...METHODS.map((m) => t(`userGuidePage.choose.rows.${r}.${m}`)),
                  ]),
                  [
                    '',
                    ...SECTIONS.map((s, i) => (
                      <a
                        key={s.id}
                        href={`#${s.id}`}
                        className="font-semibold text-primary-strong underline-offset-2 hover:underline"
                      >
                        {t('userGuidePage.choose.go', { num: ROMAN[i] })} →
                      </a>
                    )),
                  ],
                ]}
              />
            </section>

            {SECTIONS.map((section, i) => (
              <section key={section.id} className="mt-14 border-t border-border-subtle pt-10">
                <Heading id={section.id} as="h2">
                  {ROMAN[i]}. {t(`userGuidePage.sections.${section.key}.title`)}
                </Heading>
                <p className={`mt-3 ${lead}`}>{t(`userGuidePage.sections.${section.key}.intro`)}</p>
                <SummaryTable section={section} />
                <div className="mt-8 rounded-2xl border border-border-subtle bg-[#F9FCFA] px-5 pb-6 pt-4">
                  <Eyebrow>{t('userGuidePage.sharedLabel')}</Eyebrow>
                  <StepList steps={section.shared} onOpen={setZoom} />
                </div>
                {section.cases.map((c, j) =>
                  c.id === 'tk-issues' ? (
                    <div key={c.id}>
                      <Heading id={c.id} as="h3">
                        {caseNumber([j + 1])} {t(`userGuidePage.cases.${c.key}.title`)}
                      </Heading>
                      <p className="mt-2 text-[15px] leading-relaxed text-text-secondary">
                        {t(`userGuidePage.cases.${c.key}.when`)}
                      </p>
                      <Table
                        head={[
                          t('userGuidePage.issuesHead.issue'),
                          t('userGuidePage.issuesHead.fix'),
                        ]}
                        rows={ISSUES.map((k) => [
                          t(`userGuidePage.steps.${k}.title`),
                          t(`userGuidePage.steps.${k}.body`),
                        ])}
                      />
                    </div>
                  ) : (
                    <CaseBlock key={c.id} item={c} path={[j + 1]} onOpen={setZoom} />
                  )
                )}
              </section>
            ))}

            <section className="mt-14 border-t border-border-subtle pt-10">
              <Heading id="can-biet" as="h2">
                {t('userGuidePage.toc.glossary')}
              </Heading>
              <h3 className="mt-6 text-lg font-semibold text-text-strong">
                {t('userGuidePage.termsTitle')}
              </h3>
              <Table
                head={[t('userGuidePage.termsHead.term'), t('userGuidePage.termsHead.meaning')]}
                rows={TERMS.map((k) => [
                  t(`userGuidePage.terms.${k}.term`),
                  t(`userGuidePage.terms.${k}.meaning`),
                ])}
              />
              <h3 className="mt-8 text-lg font-semibold text-text-strong">
                {t('userGuidePage.errorsTitle')}
              </h3>
              <Table
                head={[t('userGuidePage.errorsHead.issue'), t('userGuidePage.errorsHead.fix')]}
                rows={ERRORS.map((k) => [
                  t(`userGuidePage.errors.${k}.issue`),
                  t(`userGuidePage.errors.${k}.fix`),
                ])}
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
