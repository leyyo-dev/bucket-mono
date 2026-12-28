# Changelog

## 2.0.18 (2026-12-28)

leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.17 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.16 (2026-12-24)

READMEs: the lists of environment keys, errors, codes and literals written by leyyo-build lists and checked with the others (broker-11)

## 2.0.15 (2026-12-23)

real-server fixes: expired uploads page by a unique order; a completion of a gone multipart upload on Ceph is not-found (file-259, bucket-330)

## 2.0.14 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 2.0.13 (2026-12-10)

bucket: S3-based providers peer @leyyo/bucket-s3 ^2.0.28 (the sdk entry they import)
