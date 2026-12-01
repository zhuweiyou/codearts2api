import { lazy } from "react"
import { Navigate } from "react-router-dom"
import type { RouteObject } from "react-router-dom"

import OverviewPage from "./pages/overview/index"

const CallersPage = lazy(() => import("./pages/callers/index"))
const ChannelsPage = lazy(() => import("./pages/channels/index"))
const UpdatePage = lazy(() => import("./pages/update/index"))

export const routes: RouteObject[] = [
  { path: "/", element: <Navigate to="/overview" replace /> },
  { path: "/overview", element: <OverviewPage /> },
  { path: "/channels", element: <ChannelsPage /> },
  { path: "/callers", element: <CallersPage /> },
  { path: "/update", element: <UpdatePage /> },
  { path: "/settings", element: <Navigate to="/channels?openSettings=network" replace /> },
  { path: "*", element: <Navigate to="/overview" replace /> },
]
