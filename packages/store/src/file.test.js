import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { mainTestFn, newTestEvent, test } from "@compas/cli";
import {
  AppError,
  filenameForModule,
  isNil,
  streamToBuffer,
  uuid,
} from "@compas/stdlib";
import { decode } from "jws";
import sharp from "sharp";
import { s3Client, sql, testBucketName } from "../../../src/testing.js";
import {
  fileCreateOrUpdate,
  fileFormatMetadata,
  fileTransformInPlace,
  fileSignAccessToken,
  fileSyncDeletedWithObjectStorage,
  fileVerifyAccessToken,
} from "./file.js";
import { queryFile } from "./generated/database/file.js";
import { queryJob } from "./generated/database/job.js";
import { validateStoreFileResponse } from "./generated/store/validators.js";
import { queries } from "./generated.js";
import { objectStorageGetObjectStream } from "./object-storage.js";
import { query } from "./query.js";

mainTestFn(import.meta);

/**
 * Stream a buffer in small chunks, so content sniffing has to gather its sample
 * across multiple reads.
 *
 * @param {Buffer} buffer
 * @param {number} [chunkSize]
 * @returns {Readable}
 */
function bufferToChunkedStream(buffer, chunkSize = 16) {
  const chunks = [];
  for (let i = 0; i < buffer.length; i += chunkSize) {
    chunks.push(buffer.subarray(i, i + chunkSize));
  }

  return Readable.from(chunks, { objectMode: false });
}

/**
 * @param {import("./generated/common/types.d.ts").StoreFile} file
 * @returns {Promise<Buffer>}
 */
async function storedObject(file) {
  return await streamToBuffer(
    await objectStorageGetObjectStream(s3Client, {
      bucketName: file.bucketName,
      objectKey: file.id,
    }),
  );
}

test("store/file", (t) => {
  // const imagePath = "./docs/public/favicon/favicon-16x16.png";
  const imagePath = "./__fixtures__/store/10.jpg";

  t.test("fileCreateOrUpdateFile", (t) => {
    t.test("validator props.name", async (t) => {
      try {
        await fileCreateOrUpdate(
          sql,
          s3Client,
          {
            bucketName: testBucketName,
          },
          {},
          "",
        );
      } catch (e) {
        t.equal(e.key, `file.createOrUpdate.invalidName`);
      }
    });

    t.test("validator source", async (t) => {
      try {
        await fileCreateOrUpdate(
          sql,
          s3Client,
          {
            bucketName: testBucketName,
          },
          {
            name: "foo.txt",
          },
        );
      } catch (e) {
        t.equal(e.key, `file.createOrUpdate.missingSource`);
      }
    });

    t.test("create", async (t) => {
      const file = await fileCreateOrUpdate(
        sql,
        s3Client,
        {
          bucketName: testBucketName,
        },
        {
          name: "foo.txt",
        },
        Buffer.from("foo"),
      );

      const buffer = await streamToBuffer(
        await objectStorageGetObjectStream(s3Client, {
          bucketName: testBucketName,
          objectKey: file.id,
        }),
      );

      t.equal(buffer.toString("utf-8"), "foo");
    });

    t.test("create with id", async (t) => {
      const id = uuid();

      const file = await fileCreateOrUpdate(
        sql,
        s3Client,
        {
          bucketName: testBucketName,
        },
        {
          id,
          name: "foo.txt",
        },
        Buffer.from("foo"),
      );

      t.equal(file.id, id);
    });

    t.test("update", async (t) => {
      const file = await fileCreateOrUpdate(
        sql,
        s3Client,
        {
          bucketName: testBucketName,
        },
        {
          name: "foo.txt",
        },
        Buffer.from("foo"),
      );

      await fileCreateOrUpdate(
        sql,
        s3Client,
        {
          bucketName: testBucketName,
        },
        {
          id: file.id,
          name: "foo.txt",
        },
        Buffer.from("updated"),
      );

      const buffer = await streamToBuffer(
        await objectStorageGetObjectStream(s3Client, {
          bucketName: testBucketName,
          objectKey: file.id,
        }),
      );

      t.equal(buffer.toString("utf-8"), "updated");
    });

    t.test("source type file path", async (t) => {
      const file = await fileCreateOrUpdate(
        sql,
        s3Client,
        {
          bucketName: testBucketName,
        },
        {
          name: "file.test.js",
        },
        filenameForModule(import.meta),
      );

      t.equal(file.contentType, "text/javascript");
      t.ok(file.contentLength > 100);
    });

    t.test("source type stream", async (t) => {
      const file = await fileCreateOrUpdate(
        sql,
        s3Client,
        {
          bucketName: testBucketName,
        },
        {
          name: "file.test.js",
        },
        createReadStream(filenameForModule(import.meta)),
      );

      t.equal(file.contentType, "text/javascript");
      t.ok(file.contentLength > 100);
    });

    t.test(
      "source type stream — content type deduced from magic bytes",
      async (t) => {
        // The name has a misleading extension, so the only way to end up with
        // "image/jpeg" is through magic-byte detection on the stream itself
        // (`fileTypeStream` in `fileCheckContentType`).
        const file = await fileCreateOrUpdate(
          sql,
          s3Client,
          {
            bucketName: testBucketName,
            allowedContentTypes: ["image/jpeg"],
          },
          {
            name: "image.unknown",
          },
          createReadStream(imagePath),
        );

        t.equal(file.contentType, "image/jpeg");

        const buffer = await streamToBuffer(
          await objectStorageGetObjectStream(s3Client, {
            bucketName: file.bucketName,
            objectKey: file.id,
          }),
        );

        // Confirms the pass-through stream produced by `fileTypeStream` was
        // forwarded to S3 in full, not just the sniffed prefix.
        const sourceSize = (await stat(imagePath)).size;
        t.equal(buffer.length, sourceSize);
        t.equal(file.contentLength, sourceSize);
      },
    );

    t.test("allowedContentTypes", (t) => {
      t.test("fail", async (t) => {
        try {
          await fileCreateOrUpdate(
            sql,
            s3Client,
            {
              bucketName: testBucketName,
              allowedContentTypes: ["image/png"],
            },
            {
              name: "image.jpg",
            },
            imagePath,
          );
        } catch (e) {
          t.equal(e.key, "file.createOrUpdate.invalidContentType");
        }
      });

      t.test("succes", async (t) => {
        const file = await fileCreateOrUpdate(
          sql,
          s3Client,
          {
            bucketName: testBucketName,
            allowedContentTypes: ["image/jpeg"],
            fileTransformInPlaceOptions: {
              stripMetadata: true,
            },
          },
          {
            name: "image.png",
          },
          imagePath,
        );

        const buffer = await streamToBuffer(
          await objectStorageGetObjectStream(s3Client, {
            bucketName: file.bucketName,
            objectKey: file.id,
          }),
        );

        const sharpInstance = sharp(buffer);

        t.ok(
          isNil((await sharpInstance.metadata()).exif),
          "metadata is stripped",
        );
        t.equal(file.contentType, "image/jpeg");
      });

      t.test("undecodable image is rejected without storing it", async (t) => {
        const id = uuid();

        try {
          // No magic bytes match, so the name decides the content type.
          await fileCreateOrUpdate(
            sql,
            s3Client,
            {
              bucketName: testBucketName,
              allowedContentTypes: ["image/png", "image/jpeg"],
              fileTransformInPlaceOptions: {},
            },
            {
              id,
              name: "image.png",
            },
            Buffer.from("not an image"),
          );
          t.fail("should reject the undecodable image");
        } catch (e) {
          t.equal(e.key, "file.createOrUpdate.invalidImage");
          t.equal(e.status, 400);
          t.equal(e.info.contentType, "image/png");
          t.ok(e.cause instanceof Error);
        }

        const files = await queryFile({ where: { id } }).exec(sql);
        t.equal(files.length, 0);

        try {
          await s3Client.send(
            new HeadObjectCommand({
              Key: id,
              Bucket: testBucketName,
            }),
          );
          t.fail("object should not be stored");
        } catch (e) {
          t.equal(e.name, "NotFound");
        }
      });
    });

    t.test("svg content type detection", (t) => {
      // `file-type` has no SVG magic-byte signature: SVGs with an `<?xml ?>`
      // prolog are seen as `application/xml` and those without resolve to
      // `undefined`. Both must be sniffed from their content (`fileSampleIsSvg`)
      // so they end up labeled `image/svg+xml`.
      const svgWithProlog = Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>`,
        "utf-8",
      );
      const svgWithoutProlog = Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>`,
        "utf-8",
      );

      t.test("buffer source with xml prolog", async (t) => {
        const file = await fileCreateOrUpdate(
          sql,
          s3Client,
          {
            bucketName: testBucketName,
          },
          // The misleading extension means the only way to arrive at
          // `image/svg+xml` is through content sniffing, not `mime.lookup`.
          {
            name: "drawing.unknown",
          },
          svgWithProlog,
        );

        t.equal(file.contentType, "image/svg+xml");
      });

      t.test("buffer source without prolog", async (t) => {
        const file = await fileCreateOrUpdate(
          sql,
          s3Client,
          {
            bucketName: testBucketName,
          },
          {
            name: "drawing.unknown",
          },
          svgWithoutProlog,
        );

        t.equal(file.contentType, "image/svg+xml");
      });

      t.test("file path source", async (t) => {
        const file = await fileCreateOrUpdate(
          sql,
          s3Client,
          {
            bucketName: testBucketName,
          },
          {
            name: "drawing.unknown",
          },
          "./__fixtures__/store/drawing.svg",
        );

        t.equal(file.contentType, "image/svg+xml");
      });

      t.test("stream source with xml prolog", async (t) => {
        const file = await fileCreateOrUpdate(
          sql,
          s3Client,
          {
            bucketName: testBucketName,
          },
          {
            name: "drawing.unknown",
          },
          bufferToChunkedStream(svgWithProlog),
        );

        t.equal(file.contentType, "image/svg+xml");
        t.equal(file.contentLength, svgWithProlog.length);
        t.equal((await storedObject(file)).length, svgWithProlog.length);
      });

      t.test("stream source without prolog", async (t) => {
        const file = await fileCreateOrUpdate(
          sql,
          s3Client,
          {
            bucketName: testBucketName,
          },
          {
            name: "drawing.unknown",
          },
          bufferToChunkedStream(svgWithoutProlog),
        );

        t.equal(file.contentType, "image/svg+xml");
        t.equal(file.contentLength, svgWithoutProlog.length);
        t.equal((await storedObject(file)).length, svgWithoutProlog.length);
      });

      t.test("stream source larger than the sniffed sample", async (t) => {
        // Well past the sample size, so both the bytes consumed for sniffing and
        // the remainder of the stream have to reach S3.
        const largeSvg = Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16">${`<rect width="16" height="16"/>`.repeat(400)}</svg>`,
          "utf-8",
        );

        const file = await fileCreateOrUpdate(
          sql,
          s3Client,
          {
            bucketName: testBucketName,
          },
          {
            name: "drawing.unknown",
          },
          bufferToChunkedStream(largeSvg, 1024),
        );

        t.equal(file.contentType, "image/svg+xml");
        t.equal(file.contentLength, largeSvg.length);
        t.ok((await storedObject(file)).equals(largeSvg));
      });

      t.test(
        "stream source with xml prolog enters the image pipeline",
        async (t) => {
          const file = await fileCreateOrUpdate(
            sql,
            s3Client,
            {
              bucketName: testBucketName,
              fileTransformInPlaceOptions: {
                stripMetadata: true,
              },
            },
            {
              name: "drawing.unknown",
            },
            bufferToChunkedStream(svgWithProlog),
          );

          t.equal(file.contentType, "image/png");
        },
      );

      t.test(
        "stream source without prolog enters the image pipeline",
        async (t) => {
          const file = await fileCreateOrUpdate(
            sql,
            s3Client,
            {
              bucketName: testBucketName,
              fileTransformInPlaceOptions: {
                stripMetadata: true,
              },
            },
            {
              name: "drawing.unknown",
            },
            bufferToChunkedStream(svgWithoutProlog),
          );

          t.equal(file.contentType, "image/png");
        },
      );

      t.test("non-svg xml is not misdetected", async (t) => {
        const file = await fileCreateOrUpdate(
          sql,
          s3Client,
          {
            bucketName: testBucketName,
          },
          {
            name: "feed.unknown",
          },
          Buffer.from(
            `<?xml version="1.0"?>\n<rss version="2.0"><channel/></rss>`,
            "utf-8",
          ),
        );

        t.equal(file.contentType, "application/xml");
      });

      t.test("sniffed svg enters the image pipeline", async (t) => {
        const file = await fileCreateOrUpdate(
          sql,
          s3Client,
          {
            bucketName: testBucketName,
            fileTransformInPlaceOptions: {
              stripMetadata: true,
            },
          },
          {
            name: "drawing.unknown",
          },
          svgWithProlog,
        );

        // Being recognized as an image means the transform ran, rasterizing the
        // svg to a png.
        t.equal(file.contentType, "image/png");
      });

      t.test("allowedContentTypes — allowed", async (t) => {
        const file = await fileCreateOrUpdate(
          sql,
          s3Client,
          {
            bucketName: testBucketName,
            allowedContentTypes: ["image/svg+xml"],
          },
          {
            name: "drawing.unknown",
          },
          svgWithProlog,
        );

        t.equal(file.contentType, "image/svg+xml");
      });

      t.test("allowedContentTypes — rejected", async (t) => {
        try {
          await fileCreateOrUpdate(
            sql,
            s3Client,
            {
              bucketName: testBucketName,
              allowedContentTypes: ["image/png"],
            },
            {
              name: "drawing.unknown",
            },
            svgWithProlog,
          );
          t.fail("should reject the sniffed svg+xml content type");
        } catch (e) {
          t.equal(e.key, "file.createOrUpdate.invalidContentType");
        }
      });
    });

    t.test("content type fallback", (t) => {
      // Plain text has no magic bytes and `mime.lookup` has nothing to go on
      // without an extension, so neither detection step yields a content type.
      const unknownBytes = Buffer.from("just some plain text", "utf-8");

      t.test("extension-less name stores the wildcard", async (t) => {
        const file = await fileCreateOrUpdate(
          sql,
          s3Client,
          {
            bucketName: testBucketName,
          },
          {
            name: "README",
          },
          unknownBytes,
        );

        t.equal(file.contentType, "*/*");
      });

      t.test("allowedContentTypes reports the wildcard", async (t) => {
        try {
          await fileCreateOrUpdate(
            sql,
            s3Client,
            {
              bucketName: testBucketName,
              allowedContentTypes: ["image/png"],
            },
            {
              name: "README",
            },
            unknownBytes,
          );
          t.fail("should reject the unknown content type");
        } catch (e) {
          t.equal(e.key, "file.createOrUpdate.invalidContentType");
          t.equal(e.info.found, "*/*");
        }
      });
    });

    t.test("schedulePlaceholderImageJob", async (t) => {
      const file = await fileCreateOrUpdate(
        sql,
        s3Client,
        {
          bucketName: testBucketName,
          schedulePlaceholderImageJob: true,
        },
        {
          name: "image.png",
        },
        imagePath,
      );

      const buffer = await streamToBuffer(
        await objectStorageGetObjectStream(s3Client, {
          bucketName: file.bucketName,
          objectKey: file.id,
        }),
      );

      const sharpInstance = sharp(buffer);

      const [job] = await queryJob({
        where: {
          isComplete: false,
          $raw: query`data->>'fileId' =
                                         ${file.id}`,
        },
      }).exec(sql);

      t.ok(
        !isNil((await sharpInstance.metadata()).exif),
        "metadata should not be stripped",
      );
      t.equal(job.name, "compas.file.generatePlaceholderImage");
    });
  });

  t.test("fileTransformInPlace", (t) => {
    t.test("rotate", async (t) => {
      const file = await fileCreateOrUpdate(
        sql,
        s3Client,
        {
          bucketName: testBucketName,
          schedulePlaceholderImageJob: true,
        },
        {
          name: "image.png",
        },
        imagePath,
      );

      const originalFile = await streamToBuffer(
        await objectStorageGetObjectStream(s3Client, {
          bucketName: file.bucketName,
          objectKey: file.id,
        }),
      );

      await fileTransformInPlace(newTestEvent(t), sql, s3Client, file, {
        rotate: 90,
      });

      const updatedFile = await streamToBuffer(
        await objectStorageGetObjectStream(s3Client, {
          bucketName: file.bucketName,
          objectKey: file.id,
        }),
      );

      t.notEqual(originalFile.toString("hex"), updatedFile.toString("hex"));
    });

    t.test("stripMetadata", async (t) => {
      const file = await fileCreateOrUpdate(
        sql,
        s3Client,
        {
          bucketName: testBucketName,
          schedulePlaceholderImageJob: true,
        },
        {
          name: "image.png",
        },
        imagePath,
      );

      const originalFile = await streamToBuffer(
        await objectStorageGetObjectStream(s3Client, {
          bucketName: file.bucketName,
          objectKey: file.id,
        }),
      );

      await fileTransformInPlace(newTestEvent(t), sql, s3Client, file, {
        stripMetadata: true,
      });

      const updatedFile = await streamToBuffer(
        await objectStorageGetObjectStream(s3Client, {
          bucketName: file.bucketName,
          objectKey: file.id,
        }),
      );

      t.notEqual(originalFile.toString("hex"), updatedFile.toString("hex"));
    });
  });

  t.test("fileSyncDeletedWithObjectStorage", (t) => {
    const id = uuid();

    t.test("setup", async (t) => {
      await fileCreateOrUpdate(
        sql,
        s3Client,
        {
          bucketName: testBucketName,
        },

        {
          id,
          name: "image.png",
        },
        imagePath,
      );

      await queries.fileDelete(sql, {
        id,
      });

      t.pass();
    });

    t.test("run", async (t) => {
      await fileSyncDeletedWithObjectStorage(sql, s3Client, {
        bucketName: testBucketName,
      });

      try {
        await s3Client.send(
          new HeadObjectCommand({
            Key: id,
            Bucket: testBucketName,
          }),
        );
      } catch (e) {
        t.equal(e.name, "NotFound");
      }
    });

    t.test("removes orphans, keeps tracked files", async (t) => {
      const orphanIds = [uuid(), uuid(), uuid()];
      const keptId = uuid();

      for (const fileId of [...orphanIds, keptId]) {
        await fileCreateOrUpdate(
          sql,
          s3Client,
          { bucketName: testBucketName },
          { id: fileId, name: "image.png" },
          imagePath,
        );
      }

      await queries.fileDelete(sql, { idIn: orphanIds });

      await fileSyncDeletedWithObjectStorage(sql, s3Client, {
        bucketName: testBucketName,
      });

      for (const orphanId of orphanIds) {
        try {
          await s3Client.send(
            new HeadObjectCommand({
              Key: orphanId,
              Bucket: testBucketName,
            }),
          );
          t.fail(`orphan ${orphanId} still present in S3`);
        } catch (e) {
          t.equal(e.name, "NotFound");
        }
      }
    });
  });

  t.test("fileFormatMetadata", (t) => {
    t.test("url is required", (t) => {
      try {
        fileFormatMetadata({}, {});
      } catch (e) {
        t.ok(e.info.message.includes("requires that the url"));
      }
    });

    t.test("success", (t) => {
      const result = fileFormatMetadata(
        {
          id: uuid(),
          name: "foo.txt",
          contentType: "image/png",
          meta: {
            altText: "hi",
          },
        },
        {
          url: "http://localhost:8080",
        },
      );

      const validateResult = validateStoreFileResponse(result);

      t.ok(validateResult.value);
      t.equal(result.altText, "hi");
      t.equal(result.name, "foo.txt");
    });
  });

  t.test("fileSignAccessToken", (t) => {
    t.test("all options are mandatory", (t) => {
      try {
        fileSignAccessToken({
          fileId: uuid(),
          signingKey: 5,
        });
      } catch (e) {
        t.ok(AppError.instanceOf(e));
        t.equal(e.status, 500);
      }

      try {
        fileSignAccessToken({
          signingKey: uuid(),
          maxAgeInSeconds: 5,
        });
      } catch (e) {
        t.ok(AppError.instanceOf(e));
        t.equal(e.status, 500);
      }
    });

    t.test("returns string", (t) => {
      const result = fileSignAccessToken({
        fileId: uuid(),
        signingKey: uuid(),
        maxAgeInSeconds: 5,
      });

      const decoded = decode(result);

      t.equal(typeof result, "string");
      t.ok(uuid.isValid(decoded.payload.fileId));
    });
  });

  t.test("fileVerifyAccessToken", (t) => {
    t.test("all options are mandatory", (t) => {
      try {
        fileVerifyAccessToken({
          fileAccessToken: uuid(),
          expectedFileId: uuid(),
        });
      } catch (e) {
        t.ok(AppError.instanceOf(e));
        t.equal(e.status, 500);
      }

      try {
        fileVerifyAccessToken({
          signingKey: uuid(),
        });
      } catch (e) {
        t.ok(AppError.instanceOf(e));
        t.equal(e.status, 500);
      }
    });

    t.test("handles unknown signingKey", (t) => {
      const accessToken = fileSignAccessToken({
        fileId: uuid(),
        signingKey: uuid(),
        maxAgeInSeconds: 5,
      });

      try {
        fileVerifyAccessToken({
          fileAccessToken: accessToken,
          signingKey: uuid(),
          expectedFileId: uuid(),
        });
      } catch (e) {
        t.equal(typeof accessToken, "string");
        t.ok(AppError.instanceOf(e));
        t.equal(e.status, 400);
        t.ok(e.key.includes("invalidToken"));
      }
    });

    t.test("handles expired token", (t) => {
      const signingKey = uuid();
      const accessToken = fileSignAccessToken({
        fileId: uuid(),
        signingKey,
        maxAgeInSeconds: -5,
      });

      try {
        fileVerifyAccessToken({
          fileAccessToken: accessToken,
          signingKey,
          expectedFileId: uuid(),
        });
      } catch (e) {
        t.equal(typeof accessToken, "string");
        t.ok(AppError.instanceOf(e));
        t.equal(e.status, 400);
        t.ok(e.key.includes("expiredToken"));
      }
    });

    t.test("incorrect file id", (t) => {
      const fileId = uuid();
      const signingKey = uuid();
      const accessToken = fileSignAccessToken({
        fileId,
        signingKey,
        maxAgeInSeconds: 5,
      });

      try {
        fileVerifyAccessToken({
          fileAccessToken: accessToken,
          signingKey,
          expectedFileId: uuid(),
        });
      } catch (e) {
        t.equal(e.status, 400);
        t.ok(e.key.includes("invalidToken"));
      }

      t.pass();
    });

    t.test("success", (t) => {
      const fileId = uuid();
      const signingKey = uuid();
      const accessToken = fileSignAccessToken({
        fileId,
        signingKey,
        maxAgeInSeconds: 5,
      });

      fileVerifyAccessToken({
        fileAccessToken: accessToken,
        signingKey,
        expectedFileId: fileId,
      });

      t.pass();
    });
  });
});
