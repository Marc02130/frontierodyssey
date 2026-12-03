import { type EmailOtpType } from '@supabase/supabase-js'
import { type NextRequest } from 'next/server'

import { createClient } from '@/utils/supabase/server'
import { redirect } from 'next/navigation'

const DEFAULT_NEXT = '/'
const PLACEHOLDER_ORIGIN = 'http://confirm.invalid'

// Only same-origin paths are allowed. The value is parsed the way a browser
// would (tabs/newlines stripped, backslashes treated as slashes) and only the
// normalized path, query and fragment are returned, so nothing that resolves
// to another host or scheme can reach the Location header.
function safeNext(value: string | null): string {
  if (!value || !value.startsWith('/')) return DEFAULT_NEXT

  let url: URL
  try {
    url = new URL(value, PLACEHOLDER_ORIGIN)
  } catch {
    return DEFAULT_NEXT
  }
  if (url.origin !== PLACEHOLDER_ORIGIN) return DEFAULT_NEXT

  const path = `${url.pathname}${url.search}${url.hash}`
  if (!path.startsWith('/') || path.startsWith('//')) return DEFAULT_NEXT
  return path
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url)
  const token_hash = searchParams.get('token_hash')
  const type = searchParams.get('type') as EmailOtpType | null
  const next = safeNext(searchParams.get('next'))

  if (token_hash && type) {
    const supabase = await createClient()

    const { error } = await supabase.auth.verifyOtp({
      type,
      token_hash,
    })
    if (!error) {
      // redirect user to specified redirect URL or root of app
      redirect(next)
    }
  }

  // redirect the user to an error page with some instructions
  redirect('/error')
}
