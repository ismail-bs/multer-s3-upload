## What and why

## Checklist

- [ ] `npm run gates` passes
- [ ] Every upload ends with a stored file or an error, and a failed upload leaves nothing: a new case has a test
- [ ] `req.file` and the request to S3 are still the same as with `multer-s3` 3.x, or the difference is in the README
- [ ] README and `index.d.ts` match the code
- [ ] A changeset is added for changes that users notice (`npx changeset`)
- [ ] No access keys, no real bucket names, no real personal data
