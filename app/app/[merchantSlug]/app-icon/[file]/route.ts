import { NextResponse } from "next/server";
import { getPublicClinic } from "@/lib/public-clinic";
import { loadIconSource, parseIconFile, renderAppIcon } from "@/lib/app-icon";
import { imageCacheControl, renderedImages } from "@/lib/rendered-image-cache";

export async function GET(req: Request, { params }: { params: Promise<{ merchantSlug: string; file: string }> }) {
  const { merchantSlug, file } = await params;
  const variant = parseIconFile(file);
  const clinic = variant ? await getPublicClinic(merchantSlug) : null;
  if (!variant || !clinic) return new NextResponse("Not found", { status: 404 });

  const png = await renderedImages.get(`icon:${clinic.id}:${file}:${clinic.version}`, async () =>
    renderAppIcon(await loadIconSource(clinic.appIconUrl), variant, { name: clinic.name, color: clinic.color }),
  );
  return new NextResponse(new Uint8Array(png), {
    headers: {
      "Content-Type": "image/png",
      // URLs carry ?v=<branding version>, so a changed branding gets a new
      // URL; only the current one is drawn and kept (lib/rendered-image-cache.ts).
      "Cache-Control": imageCacheControl(req.url, clinic.version),
    },
  });
}
