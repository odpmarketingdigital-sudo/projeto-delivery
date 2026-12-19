"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import {
  BANNER_IMAGE_PRESET,
  LOGO_IMAGE_PRESET,
  resizeAndCropToWebP,
  type ImagePreset,
  type ResizedImage,
} from "@/lib/image-resize";

/**
 * Upload das imagens da vitrine (**logo** e **banner**) da página
 * `/painel/configuracoes/loja`.
 *
 * Porte fiel do fluxo que vivia no `/painel/configuracoes` monolítico:
 *
 *  1. o arquivo escolhido é recortado/otimizado **no navegador** (canvas) no
 *     preset do campo — logo 1:1 (500×500) e banner 3:1 (1200×400), WebP 85%
 *     (`lib/image-resize.ts`);
 *  2. o WebP gerado é enviado ao Storage (`products/<establishment_id>/…`) e a
 *     URL pública fica em `status: "stored"`;
 *  3. a gravação em `establishments` acontece no `PUT /api/establishment` da
 *     página (botão "Salvar alterações"), junto com nome/descrição.
 *
 * As object URLs das prévias são rastreadas e revogadas ao serem substituídas
 * ou quando o componente desmonta (evita vazamento de memória), e cada campo
 * tem um contador de jobs para descartar o resultado de um arquivo antigo se o
 * lojista trocar a imagem no meio do processamento.
 */

const STORAGE_BUCKET = "products";
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const ACCEPTED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
const ALLOWED_EXT = new Set(["png", "jpg", "jpeg", "webp"]);

/** `accept` do input nativo de arquivo (PNG, JPG e WebP). */
export const ACCEPT_ATTR = ACCEPTED_IMAGE_TYPES.join(",");

export type StoreImageField = "logo_url" | "banner_url";

/** Presets de recorte/otimização aplicados no navegador antes do upload. */
export const IMAGE_PRESETS: Record<StoreImageField, ImagePreset> = {
  logo_url: LOGO_IMAGE_PRESET,
  banner_url: BANNER_IMAGE_PRESET,
};

export interface PreviewState {
  /**
   * `processing` = canvas recortando/convertendo; `uploading` = enviando o
   * arquivo já otimizado para o Storage; `stored` = URL pública disponível.
   */
  status: "idle" | "processing" | "uploading" | "stored";
  url?: string;
  /**
   * Object URL (`URL.createObjectURL`) da imagem **já otimizada** — usada para
   * a prévia antes (e durante) o upload para o Storage.
   */
  previewUrl?: string;
  /** Nome do arquivo exibido ao lado do botão (o otimizado, quando houver). */
  fileName?: string;
  /** Tamanho do arquivo em bytes (formatado na interface como KB/MB). */
  fileSize?: number;
  /** Tamanho do arquivo original escolhido pelo lojista (para comparação). */
  originalSize?: number;
  /** Largura final em pixels (após o recorte/redimensionamento). */
  width?: number;
  /** Altura final em pixels (após o recorte/redimensionamento). */
  height?: number;
  error?: string;
}

function fileNameFor(file: File): string {
  const name = file.name.includes(".")
    ? (file.name.split(".").pop() ?? "").toLowerCase()
    : "";
  const ext = name && ALLOWED_EXT.has(name) ? name : "";
  return `${crypto.randomUUID()}${ext ? "." + ext : ".png"}`;
}

function buildStoragePath(establishmentId: string, fileName: string): string {
  return `${establishmentId}/${fileName}`;
}

async function uploadToStorage(
  supabase: ReturnType<typeof createClient>,
  establishmentId: string,
  file: File
): Promise<string> {
  const fileName = fileNameFor(file);
  const path = buildStoragePath(establishmentId, fileName);
  const { error } = await supabase.storage
    .from(STORAGE_BUCKET)
    .upload(path, file, { cacheControl: "3600" });
  if (error) throw new Error(error.message);
  const { data: { publicUrl } = {} } = supabase.storage
    .from(STORAGE_BUCKET)
    .getPublicUrl(path);
  if (!publicUrl) throw new Error("URL pública não gerada pelo storage.");
  return publicUrl;
}

export interface UseStoreImagesResult {
  /** Estado do campo logo (prévia/upload). */
  logo: PreviewState;
  /** Estado do campo banner (prévia/upload). */
  banner: PreviewState;
  /** Existe alguma imagem já enviada ao Storage aguardando o "Salvar". */
  hasStored: boolean;
  /** `true` enquanto algum upload/canvas está em andamento. */
  isBusy: boolean;
  /** Processa e envia um arquivo para o campo informado. */
  handleFile: (field: StoreImageField, file: File) => Promise<void>;
  /** Descarta a prévia pendente de um campo (volta para a imagem salva). */
  clearField: (field: StoreImageField) => void;
}

export function useStoreImages(
  establishmentId: string | null
): UseStoreImagesResult {
  const supabase = useMemo(() => createClient(), []);
  const [logo, setLogo] = useState<PreviewState>({ status: "idle" });
  const [banner, setBanner] = useState<PreviewState>({ status: "idle" });
  // Object URLs criadas para as prévias — rastreadas para serem revogadas ao
  // desmontar (evita vazamento de memória).
  const objectUrlsRef = useRef<Set<string>>(new Set());
  // Sequência por campo: se o lojista trocar a imagem no meio do processamento
  // (canvas) ou do upload, o resultado do arquivo antigo é descartado.
  const fileJobRef = useRef<{ logo_url: number; banner_url: number }>({
    logo_url: 0,
    banner_url: 0,
  });

  const setPreview = useCallback(
    (field: StoreImageField, state: PreviewState) => {
      if (state.previewUrl) objectUrlsRef.current.add(state.previewUrl);
      const apply = field === "logo_url" ? setLogo : setBanner;
      apply((prev) => {
        // Revoga a object URL anterior quando ela for substituída ou removida
        // (senão cada arquivo selecionado ficaria retido em memória).
        if (prev.previewUrl && prev.previewUrl !== state.previewUrl) {
          URL.revokeObjectURL(prev.previewUrl);
          objectUrlsRef.current.delete(prev.previewUrl);
        }
        return state;
      });
    },
    []
  );

  // Ao desmontar, libera todas as object URLs criadas para as prévias.
  useEffect(() => {
    const urls = objectUrlsRef.current;
    return () => {
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);

  const handleFile = useCallback(
    async (field: StoreImageField, file: File) => {
      if (!establishmentId) return;
      if (
        !ACCEPTED_IMAGE_TYPES.includes(
          file.type as (typeof ACCEPTED_IMAGE_TYPES)[number]
        )
      ) {
        setPreview(field, {
          status: "idle",
          error: "Formato não suportado. Use PNG, JPG ou WebP.",
        });
        return;
      }
      if (file.size > MAX_FILE_BYTES) {
        setPreview(field, { status: "idle", error: "Máximo de 20 MB." });
        return;
      }

      const preset = IMAGE_PRESETS[field];
      const jobId = ++fileJobRef.current[field];
      /** `true` quando outro arquivo foi escolhido depois deste. */
      const isStale = () => fileJobRef.current[field] !== jobId;

      // Etapa 1 — Canvas: recorta na proporção do preset (1:1 na logo, 3:1 no
      // banner) e converte para WebP 85%. Nada é enviado ao Storage ainda.
      setPreview(field, {
        status: "processing",
        fileName: file.name,
        fileSize: file.size,
        originalSize: file.size,
      });

      let optimized: ResizedImage;
      try {
        optimized = await resizeAndCropToWebP(file, {
          ...preset,
          fileName: field === "logo_url" ? "logo" : "banner",
        });
      } catch (err) {
        if (isStale()) return;
        setPreview(field, {
          status: "idle",
          error:
            err instanceof Error ? err.message : "Falha ao processar a imagem.",
        });
        return;
      }
      if (isStale()) return;

      // Etapa 2 — prévia do resultado já otimizado (object URL do WebP gerado,
      // não do arquivo original) e envio do arquivo final ao Storage.
      const previewUrl = URL.createObjectURL(optimized.blob);
      const optimizedMeta = {
        previewUrl,
        fileName: optimized.file.name,
        fileSize: optimized.file.size,
        originalSize: file.size,
        width: optimized.width,
        height: optimized.height,
      };
      setPreview(field, { status: "uploading", ...optimizedMeta });

      try {
        const url = await uploadToStorage(supabase, establishmentId, optimized.file);
        if (isStale()) {
          URL.revokeObjectURL(previewUrl);
          objectUrlsRef.current.delete(previewUrl);
          return;
        }
        setPreview(field, { status: "stored", url, ...optimizedMeta });
      } catch (err) {
        if (isStale()) {
          URL.revokeObjectURL(previewUrl);
          objectUrlsRef.current.delete(previewUrl);
          return;
        }
        // Falha no upload → descarta a prévia (setPreview revoga a object URL)
        // e volta para a imagem salva, exibindo o erro abaixo do input.
        setPreview(field, {
          status: "idle",
          error: err instanceof Error ? err.message : "Falha no upload.",
        });
      }
    },
    [establishmentId, setPreview, supabase]
  );

  const clearField = useCallback(
    (field: StoreImageField) => {
      setPreview(field, { status: "idle" });
    },
    [setPreview]
  );

  const hasStored = logo.status === "stored" || banner.status === "stored";
  const isBusy =
    logo.status === "processing" ||
    logo.status === "uploading" ||
    banner.status === "processing" ||
    banner.status === "uploading";

  return { logo, banner, hasStored, isBusy, handleFile, clearField };
}
