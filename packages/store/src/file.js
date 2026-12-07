import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { DeleteObjectsCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import {
  AppError,
  eventStart,
  eventStop,
  isNil,
  streamToBuffer,
  uuid,
} from "@compas/stdlib";
import {
  fileTypeFromBuffer,
  fileTypeFromFile,
  fileTypeStream,
} from "file-type";
import { decode, sign, verify } from "jws";
import mime from "mime-types";
import sharp from "sharp";
import { queryFile } from "./generated/database/file.js";
import { queries } from "./generated.js";
import {
  objectStorageGetObjectStream,
  objectStorageListObjects,
} from "./object-storage.js";
import { query } from "./query.js";
import { queueWorkerAddJob } from "./queue-worker.js";

export const STORE_FILE_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/avif",
  "image/gif",
  "image/svg+xml",
];

/**
 * Create or update a file. The file store is backed by a Postgres table and S3 object.
 * If no 'contentType' is passed, it is inferred from the 'magic bytes' from the source.
 * Defaulting to a wildcard.
 *
 * By passing in an `allowedContentTypes` array via the last options object, it is
 * possible to validate the inferred content type. This also overwrites the passed in
 * content type.
 *
 * You can set `allowedContentTypes` to `image/png, image/jpeg, image/jpg, image/webp,
 * image/avif, image/gif` if you only want to accept files that can be sent by
 * {@link fileSendTransformedImageResponse}.
 *
 * If 'fileTransformInPlaceOptions' is provided, this function will call
 * {@link fileTransformInPlace}. Note that image processing is computational heavy, so
 * in a high-throughput scenario you may want to schedule a job which calls
 * {@link fileTransformInPlace} instead of passing this option directly.
 *
 * @template {import("./generated/common/types.d.ts").StoreFileMetaInput} T
 *
 * @param {import("../index.js").Postgres} sql
 * @param {import("@aws-sdk/client-s3").S3Client} s3Client
 * @param {{
 *   bucketName: string,
 *   allowedContentTypes?: Array<string>,
 *   schedulePlaceholderImageJob?: boolean,
 *   fileTransformInPlaceOptions?: FileTransformInPlaceOptions,
 * }} options
 * @param {Omit<Partial<import("./generated/common/types.d.ts").StoreFile>, "name"|"meta"> & {
 *   name: string;
 *   meta?: T;
 * }} props
 * @param {import("stream").Readable|string|Buffer} source
 * @returns {Promise<import("./generated/common/types.d.ts").StoreFile>}
 */
export async function fileCreateOrUpdate(
  sql,
  s3Client,
  options,
  props,
  source,
) {
  if (!props?.name) {
    throw AppError.validationError(`file.createOrUpdate.invalidName`);
  }

  if (isNil(source)) {
    throw AppError.validationError(`file.createOrUpdate.missingSource`);
  }

  if (isNil(props.id)) {
    // Generate a random id if none specified. The user can also specify a random ID
    // since we use upsert below.
    props.id = uuid();
  }

  props.contentLength = props.contentLength ?? 0;

  // Since the client can lie to us, we can try to find the used content-type and save
  // that.
  if (
    Array.isArray(options.allowedContentTypes) ||
    isNil(props.contentType) ||
    props.contentType === "*/*"
  ) {
    const deduceResult = await fileCheckContentType(options, props, source);
    props.contentType = deduceResult.contentType;
    source = deduceResult.source ?? source;
  }

  props.bucketName = options.bucketName;
  // @ts-expect-error this is fine!
  props.meta = props.meta ?? {};

  if (typeof source === "string") {
    source = createReadStream(source);
  }

  if (
    options.fileTransformInPlaceOptions &&
    STORE_FILE_IMAGE_TYPES.includes(props.contentType ?? "")
  ) {
    const fileBuffer =
      Buffer.isBuffer(source) ? source : await streamToBuffer(source);

    try {
      source = await fileTransformInPlaceInternal(
        fileBuffer,
        options.fileTransformInPlaceOptions,
      );
    } catch (e) {
      // The content type comes from the magic bytes or the file name, neither of which
      // proves that sharp can decode the bytes. Truncated or mislabeled uploads fail
      // here, before anything is stored.
      throw AppError.validationError(
        "file.createOrUpdate.invalidImage",
        {
          contentType: props.contentType,
        },
        e,
      );
    }

    if (props.contentType === "image/svg+xml") {
      // After the transform, svgs are converted as png's
      // See Sharp's toBuffer docs for more information.
      props.contentType = "image/png";
    }
  }

  const upload = new Upload({
    client: s3Client,
    params: {
      Key: props.id,
      Bucket: props.bucketName,
      ContentType: props.contentType,
      Body: source,
    },
  });

  await upload.done();

  const headResult = await s3Client.send(
    new HeadObjectCommand({
      Bucket: props.bucketName,
      Key: props.id,
    }),
  );

  props.contentLength = headResult.ContentLength;

  // @ts-expect-error
  const [result] = await queries.fileUpsertOnId(sql, props);

  if (
    options.schedulePlaceholderImageJob &&
    STORE_FILE_IMAGE_TYPES.includes(props.contentType ?? "")
  ) {
    await queueWorkerAddJob(sql, {
      name: "compas.file.generatePlaceholderImage",
      data: {
        fileId: result.id,
      },
    });
  }

  return result;
}

/**
 * The various options supported by {@link fileTransformInPlace}.
 * By default transforms SVG input in to PNG. This can't be disabled, skip calling this
 * method on SVG inputs if that's not the wanted behavior.
 *
 * All operations use [Sharp](https://sharp.pixelplumbing.com/) under the hood.
 *
 * @typedef {object} FileTransformInPlaceOptions
 * @property {boolean} [stripMetadata] Original image metadata is kept on the original
 *   image, but removed in the transforms. If this option is set, all metadata will be
 *   stripped on the original as well. You may want to do this for files that are
 *   publicly accessible.
 * @property {number|false} [rotate] The angle to rotate to. If not provided, an auto *
 *   rotation will be attempted based on the image metadata.
 */

/**
 * Internal operations on the buffer. Returns a new transformed buffer.
 *
 * @param {Buffer} fileBuffer
 * @param {FileTransformInPlaceOptions} operations
 * @returns {Promise<Buffer>}
 */
async function fileTransformInPlaceInternal(fileBuffer, operations) {
  const sharpInstance = sharp(fileBuffer, { failOn: "error" });

  if (operations.stripMetadata !== true) {
    sharpInstance.withMetadata({});
  }

  if (operations.rotate !== false) {
    if (Number.isInteger(operations.rotate)) {
      sharpInstance.rotate(operations.rotate);
    } else {
      sharpInstance.rotate();
    }
  }

  return await sharpInstance.toBuffer();
}

/**
 * Edit the file in place, resetting the placeholder and transforms.
 *
 * Supports:
 * - Rotating the image
 *
 * @param {import("@compas/stdlib").InsightEvent} event
 * @param {import("../index.js").Postgres} sql
 * @param {import("@aws-sdk/client-s3").S3Client} s3Client
 * @param {import("./generated/common/types.d.ts").StoreFile} file
 * @param {FileTransformInPlaceOptions} operations
 * @returns {Promise<void>}
 */
export async function fileTransformInPlace(
  event,
  sql,
  s3Client,
  file,
  operations,
) {
  eventStart(event, "file.transformInPlace");

  if (!STORE_FILE_IMAGE_TYPES.includes(file.contentType)) {
    // Don't even attempt it.
    eventStop(event);
    return;
  }

  const fileStream = await objectStorageGetObjectStream(s3Client, {
    bucketName: file.bucketName,
    objectKey: file.id,
  });

  const fileBuffer = await streamToBuffer(fileStream);
  const transformedBuffer = await fileTransformInPlaceInternal(
    fileBuffer,
    operations,
  );

  await fileCreateOrUpdate(
    sql,
    s3Client,
    {
      bucketName: file.bucketName,
      schedulePlaceholderImageJob: true,
    },
    {
      id: file.id,
      name: file.name,
      meta: {
        ...file.meta,
        transforms: undefined,
        transformedFromOriginal: undefined,
        originalHeight: undefined,
        originalWidth: undefined,
        placeholderImage: undefined,
      },
    },
    transformedBuffer,
  );

  eventStop(event);
}

const STORE_CONTENT_TYPE_SAMPLE_SIZE = 4100;

/**
 * Read the leading bytes of a file, used for content-type sniffing.
 *
 * @param {string} filePath
 * @returns {Promise<Buffer>}
 */
async function fileReadContentTypeSample(filePath) {
  return await streamToBuffer(
    createReadStream(filePath, {
      start: 0,
      end: STORE_CONTENT_TYPE_SAMPLE_SIZE - 1,
    }),
  );
}

/**
 * Read the leading bytes of a stream, used for content-type sniffing. The consumed
 * bytes are replayed by the returned stream, so the full body stays intact for
 * whoever reads it next.
 *
 * @param {import("stream").Readable} stream
 * @returns {Promise<{ sample: Buffer, stream: import("stream").Readable }>}
 */
async function fileReadStreamContentTypeSample(stream) {
  const iterator = stream[Symbol.asyncIterator]();
  const chunks = [];
  let sampleLength = 0;

  while (sampleLength < STORE_CONTENT_TYPE_SAMPLE_SIZE) {
    const { value, done } = await iterator.next();
    if (done) {
      break;
    }

    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    chunks.push(chunk);
    sampleLength += chunk.length;
  }

  return {
    sample: Buffer.concat(chunks),
    stream: Readable.from(
      (async function* () {
        try {
          yield* chunks;

          for (;;) {
            const { value, done } = await iterator.next();
            if (done) {
              return;
            }

            yield value;
          }
        } finally {
          // Destroying the replay stream early should tear down the source as well.
          await iterator.return?.();
        }
      })(),
      { objectMode: false },
    ),
  };
}

/**
 * Sniff whether the provided bytes represent an SVG document.
 *
 * `file-type` has no reliable SVG magic-byte signature, so SVG is detected from
 * its textual content: an `<svg` root element, allowing a leading BOM, whitespace,
 * an XML declaration, a DOCTYPE and comments before it.
 *
 * @param {Buffer} buffer
 * @returns {boolean}
 */
function fileSampleIsSvg(buffer) {
  if (!buffer || buffer.length === 0) {
    return false;
  }

  let text = buffer
    .toString("utf-8", 0, STORE_CONTENT_TYPE_SAMPLE_SIZE)
    // eslint-disable-next-line no-irregular-whitespace
    .replace(/^﻿/, "")
    .trimStart();

  let previous;
  do {
    previous = text;
    text = text
      .replace(/^<\?xml[\s\S]*?\?>/i, "")
      .replace(/^<!DOCTYPE[\s\S]*?>/i, "")
      .replace(/^<!--[\s\S]*?-->/, "")
      .trimStart();
  } while (text !== previous);

  return /^<svg[\s/>]/i.test(text);
}

/**
 * Infer the contentType and check against the allowed content types.
 * This checks the magic bytes of the provided source to deduce the content type.
 *
 * @param {{
 *   bucketName: string,
 *   allowedContentTypes?: Array<string>,
 *   schedulePlaceholderImageJob?: boolean,
 * }} options
 * @param {Partial<import("./generated/common/types.d.ts").StoreFile> & Pick<import("./generated/common/types.d.ts").StoreFile,
 *   "name">} props
 * @param {import("stream").Readable|string|Buffer} source
 * @returns {Promise<{
 *   source: import("stream").Readable|string|Buffer,
 *   contentType: string,
 * }>}
 */
async function fileCheckContentType(options, props, source) {
  let contentType = undefined;
  let svgSample = undefined;

  if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
    const result = await fileTypeFromBuffer(source);
    contentType = result?.mime;
    svgSample = Buffer.isBuffer(source) ? source : Buffer.from(source);
  } else if (typeof source === "string") {
    const result = await fileTypeFromFile(source);
    contentType = result?.mime;
    svgSample = await fileReadContentTypeSample(source);
  } else if (
    typeof source?.pipe === "function" && // @ts-ignore
    typeof source?._read === "function"
  ) {
    const sampled = await fileReadStreamContentTypeSample(source);
    svgSample = sampled.sample;

    const sourceWithFileType = await fileTypeStream(
      // @ts-ignore
      Readable.toWeb(sampled.stream),
    );

    // Set source to the new pass through stream created by `fileTypeStream`
    source = Readable.fromWeb(sourceWithFileType);
    contentType = sourceWithFileType.fileType?.mime;
  }

  // `file-type` detects via magic bytes and has no reliable SVG signature: SVGs
  // without an XML prolog resolve to `undefined`, while SVGs with a `<?xml ?>`
  // prolog are misdetected as `application/xml`. Both cases would skip the image
  // pipeline (and the SVG -> PNG transform in `fileCreateOrUpdate`), so sniff the
  // content sample instead.
  if (
    svgSample &&
    (isNil(contentType) ||
      contentType === "application/xml" ||
      contentType === "text/xml") &&
    fileSampleIsSvg(svgSample)
  ) {
    contentType = "image/svg+xml";
  }

  // `mime.lookup` returns `false` for unknown or extension-less names, which `??`
  // would pass through as the content type.
  contentType = contentType ?? (mime.lookup(props.name) || "*/*");

  if (
    Array.isArray(options.allowedContentTypes) &&
    !options.allowedContentTypes.includes(contentType)
  ) {
    throw AppError.validationError("file.createOrUpdate.invalidContentType", {
      found: contentType,
      allowed: options.allowedContentTypes,
    });
  }

  return {
    source,
    contentType,
  };
}

/**
 * File deletes should be done via `queries.storeFileDelete()`. By calling this
 * function, all files that don't exist in the database will be removed from the S3
 * bucket
 *
 * @param {import("../index.js").Postgres} sql
 * @param {import("@aws-sdk/client-s3").S3Client} s3Client
 * @param {{
 *   bucketName: string,
 * }} options
 * @returns {Promise<void>}
 */
export async function fileSyncDeletedWithObjectStorage(sql, s3Client, options) {
  // Delete transformations where the original is already removed
  await queries.fileDelete(sql, {
    $raw: query`meta->>'transformedFromOriginal' IS NOT NULL AND NOT EXISTS (SELECT FROM "file" f2 WHERE f2.id = (f.meta->>'transformedFromOriginal')::uuid)`,
  });

  const objectsInStore = new Set(
    (
      await queryFile({
        select: ["id"],
        where: {
          bucketName: options.bucketName,
        },
      }).execRaw(sql)
    ).map((it) => it.id),
  );

  // S3 supports up to 1000 deletions in a single request
  const maxSetSize = 1000;
  let pending = [];

  const flush = async () => {
    if (pending.length === 0) return;
    await s3Client.send(
      new DeleteObjectsCommand({
        Bucket: options.bucketName,
        Delete: {
          Objects: pending,
          Quiet: true,
        },
      }),
    );
    pending = [];
  };

  for await (const part of objectStorageListObjects(s3Client, {
    bucketName: options.bucketName,
  })) {
    for (const obj of part?.Contents ?? []) {
      if (!obj.Key) {
        continue;
      }

      if (objectsInStore.has(obj.Key)) {
        continue;
      }

      pending.push({ Key: obj.Key });

      if (pending.length >= maxSetSize) {
        await flush();
      }
    }
  }

  await flush();
}

/**
 * Format a StoreFile, so it can be used in the response.
 *
 * @param {import("./generated/common/types.d.ts").StoreFile} file
 * @param {object} options
 * @param {string} options.url
 * @param {{
 *   signingKey: string,
 *   maxAgeInSeconds: number,
 * }} [options.signAccessToken]
 * @returns {import("./generated/common/types.d.ts").StoreFileResponse}
 */
export function fileFormatMetadata(file, options) {
  if (!options.url) {
    throw AppError.serverError({
      message: `'fileFormatMetadata' requires that the url is provided.`,
    });
  }

  if (options.signAccessToken) {
    options.url += `?accessToken=${fileSignAccessToken({
      fileId: file.id,
      maxAgeInSeconds: options.signAccessToken.maxAgeInSeconds,
      signingKey: options.signAccessToken.signingKey,
    })}`;
  } else {
    options.url += `?v=${file.id}`;
  }

  return {
    id: file.id,
    name: file.name,
    contentType: file.contentType,
    originalWidth: file.meta?.originalWidth,
    originalHeight: file.meta?.originalHeight,
    altText: file.meta?.altText,
    placeholderImage: file.meta?.placeholderImage,
    url: options.url,
  };
}

/**
 * Generate a signed string, based on the file id and the max age that it is allowed ot
 * be accessed.
 *
 * @see {fileVerifyAccessToken}
 *
 * @param {{
 *   fileId: string,
 *   signingKey: string,
 *   maxAgeInSeconds: number,
 * }} options
 * @returns {string}
 */
export function fileSignAccessToken(options) {
  if (
    typeof options.fileId !== "string" ||
    typeof options.signingKey !== "string" ||
    typeof options.maxAgeInSeconds !== "number"
  ) {
    throw AppError.serverError({
      message:
        "Incorrect arguments to 'fileSignAccessToken'. Expects fileId: string, signingKey: string, maxAgeInSeconds: number.",
    });
  }

  const d = new Date();
  d.setSeconds(d.getSeconds() + options.maxAgeInSeconds);

  return sign({
    header: {
      alg: "HS256",
      typ: "JWT",
    },
    secret: options.signingKey,
    payload: {
      fileId: options.fileId,
      exp: Math.floor(d.getTime() / 1000),
    },
  });
}

/**
 * Verify and decode the fileAccessToken returning the fileId that it was signed for.
 * Returns an Either<fileId: string, AppError>
 *
 * @see {fileSignAccessToken}
 *
 * @param {{
 *   fileAccessToken: string,
 *   signingKey: string,
 *   expectedFileId: string,
 * }} options
 * @returns {void}
 */
export function fileVerifyAccessToken(options) {
  if (
    typeof options.fileAccessToken !== "string" ||
    typeof options.signingKey !== "string" ||
    typeof options.expectedFileId !== "string" ||
    !options.fileAccessToken ||
    !options.signingKey
  ) {
    throw AppError.serverError({
      message:
        "Incorrect arguments to 'fileVerifyAndDecodeSignedAccessToken'. Expects fileAccessToken: string, signingKey: string.",
    });
  }

  let isValid;
  try {
    isValid = verify(options.fileAccessToken, "HS256", options.signingKey);
  } catch {
    isValid = false;
  }

  if (!isValid) {
    throw AppError.validationError(
      "file.verifyAndDecodeAccessToken.invalidToken",
      {},
    );
  }

  const decoded = decode(options.fileAccessToken);

  if (decoded.payload.exp * 1000 < Date.now()) {
    throw AppError.validationError(
      `file.verifyAndDecodeAccessToken.expiredToken`,
    );
  }

  if (decoded.payload.fileId !== options.expectedFileId) {
    throw AppError.validationError(
      `file.verifyAndDecodeAccessToken.invalidToken`,
    );
  }
}
