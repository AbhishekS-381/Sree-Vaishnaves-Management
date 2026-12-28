import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

interface StorageConfig {
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  publicUrl?: string
}

function getStorageConfig(): StorageConfig {
  const {
    S3_ENDPOINT,
    S3_REGION,
    S3_BUCKET,
    S3_ACCESS_KEY_ID,
    S3_SECRET_ACCESS_KEY,
    S3_PUBLIC_URL,
  } = process.env

  if (!S3_ENDPOINT || !S3_BUCKET || !S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY) {
    throw new Error(
      '[storage] S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY are required'
    )
  }

  return {
    endpoint: S3_ENDPOINT,
    region: S3_REGION ?? 'auto',
    bucket: S3_BUCKET,
    accessKeyId: S3_ACCESS_KEY_ID,
    secretAccessKey: S3_SECRET_ACCESS_KEY,
    publicUrl: S3_PUBLIC_URL || undefined,
  }
}

let cachedClient: S3Client | undefined
let cachedClientKey: string | undefined

function getS3Client(config: StorageConfig): S3Client {
  const clientKey = `${config.endpoint}|${config.region}|${config.accessKeyId}`
  if (!cachedClient || cachedClientKey !== clientKey) {
    cachedClient = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      forcePathStyle: true,
    })
    cachedClientKey = clientKey
  }
  return cachedClient
}

function normalizeKey(key: string): string {
  return key.replace(/^\/+/, '')
}

export async function uploadObject(
  key: string,
  body: Buffer | Uint8Array | ReadableStream,
  contentType: string
): Promise<void> {
  const config = getStorageConfig()
  const client = getS3Client(config)
  await client.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: normalizeKey(key),
      Body: body,
      ContentType: contentType,
    })
  )
}

export async function deleteObject(key: string): Promise<void> {
  const config = getStorageConfig()
  const client = getS3Client(config)
  await client.send(
    new DeleteObjectCommand({
      Bucket: config.bucket,
      Key: normalizeKey(key),
    })
  )
}

export function getObjectUrl(key: string): string {
  const normalizedKey = normalizeKey(key)
  const publicUrl = process.env.S3_PUBLIC_URL
  if (publicUrl) {
    return `${publicUrl.replace(/\/+$/, '')}/${normalizedKey}`
  }

  const config = getStorageConfig()
  return `${config.endpoint.replace(/\/+$/, '')}/${config.bucket}/${normalizedKey}`
}

export async function getSignedUploadUrl(key: string, expiresIn = 300): Promise<string> {
  const config = getStorageConfig()
  const client = getS3Client(config)
  const command = new PutObjectCommand({
    Bucket: config.bucket,
    Key: normalizeKey(key),
  })
  return getSignedUrl(client, command, { expiresIn })
}
