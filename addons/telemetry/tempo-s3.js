/**
 * Helm settings that move Tempo's traces from the in-cluster MinIO to an S3 bucket.
 * Null drops the MinIO keys, so Tempo uses the role of its service account.
 * @param {{ bucket: string, region: string, roleArn: string }} tempoS3
 * @returns {string[]} key=value settings for `helm --set`
 */
export function tempoS3Settings({ bucket, region, roleArn }) {
  return [
    'minio.enabled=false',
    `storage.trace.s3.bucket=${bucket}`,
    `storage.trace.s3.region=${region}`,
    `storage.trace.s3.endpoint=s3.${region}.amazonaws.com`,
    'storage.trace.s3.insecure=false',
    'storage.trace.s3.access_key=null',
    'storage.trace.s3.secret_key=null',
    `serviceAccount.annotations.eks\\.amazonaws\\.com/role-arn=${roleArn}`,
  ];
}
