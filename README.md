# Nexus AI Job Agent

An automated, premium AI Job Application System built with Next.js, Prisma, PostgreSQL (Supabase), and OpenAI.

## Features
- **Automated Sourcing**: Fetches jobs from Platsbanken (Arbetsförmedlingen API).
- **AI Scoring**: Uses OpenAI (`gpt-4o-mini`) to score jobs based on your CV profile.
- **Cover Letter Generation**: Automatically writes tailored cover letters for selected jobs (score >= 0.75) using `gpt-4o`.
- **Premium Dashboard**: A beautifully designed, interactive UI (dark mode, glassmorphism, Framer Motion animations) to review and approve applications.
- **Playwright Automation**: Includes an experimental `lib/browser-apply.ts` for browser automation (disabled by default for cloud deployment).

## Setup Instructions

1. **Clone & Install**
   ```bash
   npm install
   ```

2. **Environment Variables**
   Create a `.env.local` file (or just `.env`) with the following variables:
   ```env
   # Database connection (e.g., Supabase Postgres connection string)
   DATABASE_URL="postgresql://postgres:[YOUR-PASSWORD]@db.[YOUR-SUPABASE-REF].supabase.co:5432/postgres"

   # OpenAI API Key
   OPENAI_API_KEY="sk-..."
   ```

3. **Initialize Database**
   Push the Prisma schema to your PostgreSQL database:
   ```bash
   npx prisma db push
   ```
   *(Note: The `run-agent` API automatically seeds a dummy user profile the first time it runs if the users table is empty).*

4. **Run the Development Server**
   ```bash
   npm run dev
   ```
   Open [http://localhost:3000](http://localhost:3000) to view the dashboard.

## Usage

- **Run Agent**: Click "Run Agent Sequence" in the dashboard to trigger the scraper and AI scorer.
- **Review**: Jobs scoring >= 0.75 will appear in the "SELECTED" column along with a generated cover letter.
- **Approve**: Review the cover letter and click "Approve & Apply" to move the job to the "APPLIED" column.

## Deployment to Vercel

1. Push this repository to GitHub.
2. Import the project in Vercel.
3. Add `DATABASE_URL` and `OPENAI_API_KEY` to your Vercel Environment Variables.
4. Set the Build Command to `npm run build` and Install Command to `npm install`. Prisma will automatically generate the client via `postinstall` script (ensure you have it, or Vercel handles it natively).
5. Add a Vercel Cron Job by placing a `vercel.json` in the root:
   ```json
   {
     "crons": [
       {
         "path": "/api/run-agent",
         "schedule": "0 8 * * *" 
       }
     ]
   }
   ```
   *(This runs the agent every day at 8:00 AM).*
