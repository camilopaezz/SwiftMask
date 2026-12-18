type InlineSvgBase = {
  svg: string;
  className?: string;
};

type InlineSvgDecorative = InlineSvgBase & {
  "aria-hidden": true;
  role?: never;
  "aria-label"?: never;
};

type InlineSvgLabeled = InlineSvgBase & {
  role: "img";
  "aria-label": string;
  "aria-hidden"?: never;
};

export type InlineSvgProps = InlineSvgDecorative | InlineSvgLabeled;

export function InlineSvg({ svg, ...attributes }: InlineSvgProps) {
  return <div {...attributes} dangerouslySetInnerHTML={{ __html: svg }} />;
}
