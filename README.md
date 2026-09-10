# jabmedtech.com

Local data recovery for Jupiter and Wellington. GitHub Actions deploys `main` to Hostinger.

```bash
npm ci
npm run dev
```

Required secret: `HOSTINGER_API_TOKEN` (same org token as Media/Holdings).

After first deploy, point GoDaddy DNS for jabmedtech.com at Hostinger (stop the parking page).
